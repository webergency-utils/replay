import { OP_NAMES } from '../codec';
import
{
    DEFAULT_KEYFRAME_IDLE_GAP_MS,
    DEFAULT_KEYFRAME_MAX_ACTIVE_MS,
    DEFAULT_KEYFRAME_MAX_BOX_DELTAS,
    DEFAULT_KEYFRAME_MAX_TURNOVER_RATIO,
    DEFAULT_KEYFRAME_MIN_COOLDOWN_MS
}
    from '../constants';
import type { KeyframeBudgetConfig, ReplayEvent } from '../types';

const [ T_SNAP, T_PATCH, , , , , , , T_ANIM ] = OP_NAMES;
const { max }                                 = Math;

export function eventEndTs( ev: ReplayEvent ): number
{
    return ev.type === T_ANIM ? ev.timestamp + max( 0, ev.duration ) : ev.timestamp;
}

function createKeyframerCore( config?: Partial<KeyframeBudgetConfig> )
{
    const cfg: KeyframeBudgetConfig =
    {
        maxBoxDeltas             : config?.maxBoxDeltas ?? DEFAULT_KEYFRAME_MAX_BOX_DELTAS,
        maxViewportTurnoverRatio : config?.maxViewportTurnoverRatio ?? DEFAULT_KEYFRAME_MAX_TURNOVER_RATIO,
        maxActiveMs              : config?.maxActiveMs ?? DEFAULT_KEYFRAME_MAX_ACTIVE_MS,
        minCooldownMs            : config?.minCooldownMs ?? DEFAULT_KEYFRAME_MIN_COOLDOWN_MS,
        idleGapMs                : config?.idleGapMs ?? DEFAULT_KEYFRAME_IDLE_GAP_MS
    };

    let lastMutationTs!: number | null;
    let boxDeltas!: number;
    let activeMs!: number;
    let lastKeyframeTs!: number;
    const churnedIds = new Set<number>();

    const markEmitted = ( timestampMs: number ): void =>
    {
        boxDeltas      = 0;
        activeMs       = 0;
        lastMutationTs = null;
        lastKeyframeTs = timestampMs;
        churnedIds.clear();
    };
    markEmitted( 0 );

    const addGap = ( startTs: number ): void =>
    {
        if( lastMutationTs !== null )
        {
            const gap = startTs - lastMutationTs;

            if( gap > 0 && gap <= cfg.idleGapMs ){ activeMs += gap }
        }
    };

    return [
        cfg,
        ( event: ReplayEvent, activeBoxCount: number ): boolean =>
        {
            if( event.type === T_SNAP )
            {
                markEmitted( event.timestamp );

                return false;
            }

            if( event.type === T_PATCH )
            {
                const deltaCount = event.upserts.length + event.moves.length + event.removals.length;

                if( deltaCount === 0 ){ return false }

                boxDeltas += deltaCount;

                for( const item of event.upserts ){ churnedIds.add( item.id ) }

                for( const item of event.moves ){ churnedIds.add( item.id ) }

                for( const remId of event.removals ){ churnedIds.add( remId ) }

                addGap( event.timestamp );
                lastMutationTs = max( lastMutationTs ?? -Infinity, event.timestamp );
            }
            else if( event.type === T_ANIM )
            {
                boxDeltas += 1;
                churnedIds.add( event.targetId );

                const start = event.timestamp;
                const end   = eventEndTs( event );
                addGap( start );

                const effStart = lastMutationTs !== null ? max( start, lastMutationTs ) : start;

                if( end > effStart ){ activeMs += ( end - effStart ) }

                lastMutationTs = max( lastMutationTs ?? -Infinity, end );
            }
            else
            {
                return false;
            }

            return ( event.timestamp - lastKeyframeTs ) >= cfg.minCooldownMs
                && ( boxDeltas >= cfg.maxBoxDeltas
                    || ( activeBoxCount >= 4 && ( churnedIds.size / activeBoxCount ) >= cfg.maxViewportTurnoverRatio )
                    || activeMs >= cfg.maxActiveMs );
        },
        markEmitted
    ] as const;
}

export class AdaptiveKeyframer
{
    #c : ReturnType<typeof createKeyframerCore>;

    constructor( config?: Partial<KeyframeBudgetConfig> )
    {
        this.#c = createKeyframerCore( config );
    }

    get config(): Readonly<KeyframeBudgetConfig>
    {
        return this.#c[ 0 ];
    }

    recordEvent( event: ReplayEvent, activeBoxCount: number ): boolean
    {
        return this.#c[ 1 ]( event, activeBoxCount );
    }

    markKeyframeEmitted( timestampMs: number ): void
    {
        this.#c[ 2 ]( timestampMs );
    }

    reset(): void
    {
        this.#c[ 2 ]( 0 );
    }
}
