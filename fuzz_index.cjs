const { FuzzedDataProvider } = require('@jazzer.js/core');
const replay = require('./dist/index.cjs');

const {
    REPLAY_PROTOCOL_VERSION,
    STYLE_PROP_KEYS,
    StyleRegistry,
    cloneSessionDictionaryState,
    commitSessionDictionaryState,
    createCompactorKernel,
    createReplayDecodeContext,
    createSessionDictionaryState,
    decodeReplayFrame,
    encodeReplayFrame,
    estimateCompactBoxBytes,
    estimateCompactEventBytes,
    estimateCompactStyleBytes,
    expandTransitiveStyleIds,
    ingestContiguousReplayFrame,
    isGzipBytes,
    maskText,
    parseReplayRecordingInput,
    readBinaryInputBytes,
    resetReplayDecodeContext,
    resolveEffectiveStyleRecord,
    resolveEffectiveViewportMarginPx
} = replay;

const SAMPLE_TRANSFORMS = [
    'none',
    'translate(12px, -8px)',
    'translate3d(20px, 10px, 0px) scale(1.2)',
    'rotate(45deg)',
    'translate(50%, -50%) rotate(180deg)',
    '24px -12px',
    '1.25 0.75',
    '90deg',
    'skewX(10deg)',
    'matrix(1, 0, 0, 1, 16, 32)'
];

const SAMPLE_COLORS = [
    '#112233',
    'rgb(24, 48, 96)',
    'rgba(255, 120, 0, 0.5)',
    'transparent'
];

const ERROR_SOURCES = [
    'onerror',
    'unhandledrejection',
    'console.error',
    'manual'
];

function runUntrustedWireFuzz(fn) {
    try {
        fn();
    } catch (err) {
        if (
            err instanceof SyntaxError
            || err instanceof RangeError
            || (err instanceof Error && err.constructor === Error)
        ) {
            return;
        }
        throw err;
    }
}

function buildRandomBox(provider, id, maxStyleId) {
    const styleId = provider.consumeIntegralInRange(1, Math.max(1, maxStyleId));
    const box = {
        id,
        tag: provider.pickValue(['div', 'span', 'button', 'input', 'svg', 'img', 'p']),
        x: provider.consumeIntegralInRange(-500, 2000),
        y: provider.consumeIntegralInRange(-500, 4000),
        w: provider.consumeIntegralInRange(0, 1600),
        h: provider.consumeIntegralInRange(0, 1200),
        order: id,
        styleId
    };

    if (provider.consumeBoolean()) {
        box.parentId = id > 1 ? provider.consumeIntegralInRange(1, id - 1) : undefined;
    }
    if (provider.consumeBoolean()) {
        box.hoverStyleId = provider.consumeIntegralInRange(1, Math.max(1, maxStyleId));
    }
    if (provider.consumeBoolean()) {
        box.fixed = provider.consumeBoolean();
    }
    if (provider.consumeBoolean()) {
        box.interactive = true;
    }
    if (provider.consumeBoolean()) {
        box.scrollable = true;
        box.scrollLeft = provider.consumeIntegralInRange(0, 800);
        box.scrollTop = provider.consumeIntegralInRange(0, 1600);
    }
    if (provider.consumeBoolean()) {
        box.text = provider.consumeString(24);
    }
    if (box.tag === 'input') {
        box.inputType = provider.pickValue(['text', 'password', 'checkbox', 'number', 'email']);
        box.value = provider.consumeString(16);
        box.checked = provider.consumeBoolean();
    }

    return box;
}

function buildRandomEvent(provider, timestamp, maxBoxId) {
    const kind = provider.consumeIntegralInRange(1, 10);
    const targetId = provider.consumeIntegralInRange(1, Math.max(1, maxBoxId));

    switch (kind) {
        case 1:
            return {
                type: 'patch',
                timestamp,
                upserts: provider.consumeBoolean() ? [buildRandomBox(provider, targetId, 3)] : [],
                moves: provider.consumeBoolean()
                    ? [{
                        id: targetId,
                        x: provider.consumeIntegralInRange(-200, 1200),
                        y: provider.consumeIntegralInRange(-200, 1200),
                        fixed: provider.consumeBoolean() ? true : undefined
                    }]
                    : [],
                removals: provider.consumeBoolean() ? [provider.consumeIntegralInRange(1, Math.max(1, maxBoxId))] : [],
                hiddenIds: provider.consumeBoolean() ? [targetId] : undefined,
                shownIds: provider.consumeBoolean() ? [targetId] : undefined
            };
        case 2:
            return {
                type: 'pointer',
                timestamp,
                x: provider.consumeIntegralInRange(0, 1920),
                y: provider.consumeIntegralInRange(0, 1080)
            };
        case 3:
            return {
                type: 'click',
                timestamp,
                x: provider.consumeIntegralInRange(0, 1920),
                y: provider.consumeIntegralInRange(0, 1080),
                targetId: provider.consumeBoolean() ? targetId : undefined,
                selector: provider.consumeBoolean() ? provider.consumeString(16) : undefined
            };
        case 4:
            return {
                type: 'scroll',
                timestamp,
                scrollX: provider.consumeIntegralInRange(0, 1000),
                scrollY: provider.consumeIntegralInRange(0, 4000),
                targetId: provider.consumeBoolean() ? targetId : undefined
            };
        case 5:
            return {
                type: 'resize',
                timestamp,
                viewportW: provider.consumeIntegralInRange(320, 2560),
                viewportH: provider.consumeIntegralInRange(240, 1440),
                rootStyle: provider.consumeBoolean() ? { fontSize: '16px', color: '#111' } : undefined
            };
        case 6:
            return {
                type: 'input',
                timestamp,
                targetId,
                value: provider.consumeString(20),
                checked: provider.consumeBoolean() ? provider.consumeBoolean() : undefined,
                selector: provider.consumeBoolean() ? 'input.field' : undefined
            };
        case 7:
            return {
                type: 'error',
                timestamp,
                source: provider.pickValue(ERROR_SOURCES),
                message: provider.consumeString(32),
                stack: provider.consumeBoolean() ? provider.consumeString(48) : undefined,
                lineno: provider.consumeBoolean() ? provider.consumeIntegralInRange(1, 5000) : undefined,
                colno: provider.consumeBoolean() ? provider.consumeIntegralInRange(1, 500) : undefined,
                meta: provider.consumeBoolean() ? { code: provider.consumeIntegralInRange(0, 999), tag: provider.consumeString(8) } : undefined
            };
        case 8: {
            const loop = provider.consumeBoolean();
            return {
                type: 'animation',
                timestamp,
                targetId,
                duration: provider.consumeIntegralInRange(50, 2000),
                easing: provider.pickValue(['linear', 'ease', 'ease-in-out', 'steps(4)']),
                loop: loop ? true : undefined,
                periodMs: loop ? provider.consumeIntegralInRange(100, 2000) : undefined,
                alternate: loop && provider.consumeBoolean() ? true : undefined,
                keyframes: [
                    { offset: 0, opacity: '0', transform: provider.pickValue(SAMPLE_TRANSFORMS) },
                    { offset: 1, opacity: '1', transform: provider.pickValue(SAMPLE_TRANSFORMS) }
                ]
            };
        }
        case 9:
            return {
                type: 'flaw',
                timestamp,
                kind: provider.pickValue(['repeated-non-clickable', 'dead-control']),
                priority: provider.pickValue(['high', 'low']),
                x: provider.consumeIntegralInRange(0, 1920),
                y: provider.consumeIntegralInRange(0, 1080),
                clickCount: provider.consumeIntegralInRange(1, 10),
                targetId: provider.consumeBoolean() ? targetId : undefined
            };
        default:
            return {
                type: 'hover',
                timestamp,
                targetId: provider.consumeBoolean() ? targetId : undefined,
                hoveredIds: provider.consumeBoolean() ? [targetId] : []
            };
    }
}

module.exports.fuzz = function (data) {
    const provider = new FuzzedDataProvider(data);

    // 1. Untrusted wire & binary helper fuzzing
    const rawBytes = new Uint8Array(provider.consumeBytes(provider.consumeIntegralInRange(0, 96)));
    isGzipBytes(rawBytes);
    readBinaryInputBytes(rawBytes);
    runUntrustedWireFuzz(() => {
        decodeReplayFrame(rawBytes);
    });
    runUntrustedWireFuzz(() => {
        parseReplayRecordingInput(provider.consumeString(96));
    });

    // 2. Scanner & style helpers
    maskText(provider.consumeString(48));
    resolveEffectiveViewportMarginPx(
        provider.consumeBoolean() ? undefined : provider.consumeNumber(),
        provider.consumeIntegralInRange(0, 2000)
    );

    const registry = new StyleRegistry();
    const s1 = registry.register({
        color: provider.pickValue(SAMPLE_COLORS),
        fontSize: `${provider.consumeIntegralInRange(10, 32)}px`
    });
    const s2 = registry.register({
        color: provider.pickValue(SAMPLE_COLORS),
        bg: provider.pickValue(SAMPLE_COLORS),
        padding: '8px'
    });
    const s3 = registry.register({
        bg: provider.pickValue(SAMPLE_COLORS),
        radius: '6px',
        transform: provider.pickValue(SAMPLE_TRANSFORMS)
    });
    const styles = registry.exportStyles();
    const maxStyleId = Math.max(s1, s2, s3);

    expandTransitiveStyleIds(styles, [s1, s2, s3]);
    resolveEffectiveStyleRecord(s3, styles);
    for (const st of Object.values(styles)) {
        estimateCompactStyleBytes(st);
    }

    // 3. Multi-chunk codec encode -> decode -> contiguous ingestion round-trip
    const sessionDict = createSessionDictionaryState();
    const decodeCtx = createReplayDecodeContext();
    const sessionId = `sid-${provider.consumeIntegralInRange(1, 999)}`;
    const chunkCount = provider.consumeIntegralInRange(1, 3);
    const wireChunks = [];

    let tsCursor = 0;
    for (let fn = 1; fn <= chunkCount; fn++) {
        const boxCount = provider.consumeIntegralInRange(1, 4);
        const boxes = [];
        for (let b = 1; b <= boxCount; b++) {
            const box = buildRandomBox(provider, b, maxStyleId);
            estimateCompactBoxBytes(box);
            boxes.push(box);
        }

        const events = [];
        if (fn === 1 || provider.consumeBoolean()) {
            const snap = {
                type: 'snapshot',
                timestamp: tsCursor,
                viewportW: 1280,
                viewportH: 720,
                scrollX: 0,
                scrollY: 0,
                background: '#ffffff',
                boxes,
                totalDomNodes: boxCount + 4,
                skippedNodes: 1,
                fonts: provider.consumeBoolean() ? '@font-face{font-family:Demo;src:url("https://cdn.example.com/a.woff2")}' : undefined
            };
            estimateCompactEventBytes(snap);
            events.push(snap);
        }

        const evCount = provider.consumeIntegralInRange(0, 6);
        for (let i = 0; i < evCount; i++) {
            tsCursor += provider.consumeIntegralInRange(0, 120);
            const ev = buildRandomEvent(provider, tsCursor, boxCount);
            estimateCompactEventBytes(ev);
            events.push(ev);
        }

        const stagedDict = cloneSessionDictionaryState(sessionDict);
        const hasRootStyle = provider.consumeBoolean();
        const decodedFrame = {
            version: REPLAY_PROTOCOL_VERSION,
            sessionId,
            frameNumber: fn,
            mode: 'continuous',
            sessionOffsetMs: fn === 1 ? 0 : tsCursor,
            createdAt: 1700000000000 + fn * 1000,
            duration: Math.max(0, tsCursor),
            stats: {
                totalDomNodes: boxCount + 4,
                capturedBoxes: boxCount,
                skippedNodes: 1,
                uniqueStyles: Object.keys(styles).length,
                eventCount: events.length,
                errorCount: events.filter((e) => e.type === 'error').length,
                estimatedBytes: 0
            },
            styles,
            rootStyle: hasRootStyle
                ? { [STYLE_PROP_KEYS[0]]: '#fafafa', fontSize: '16px' }
                : undefined,
            events
        };

        const encoded = encodeReplayFrame(decodedFrame, stagedDict);
        commitSessionDictionaryState(sessionDict, stagedDict);
        wireChunks.push({ fn, encoded, expectedCount: events.length, hasRootStyle });
    }

    for (const item of wireChunks) {
        const out = decodeReplayFrame(JSON.stringify(item.encoded), decodeCtx);
        if (out.version !== REPLAY_PROTOCOL_VERSION || out.events.length !== item.expectedCount) {
            throw new Error('Codec round-trip event count or version mismatch');
        }
        if (!item.hasRootStyle && out.rootStyle !== undefined) {
            throw new Error('Codec failed to clear rootStyle on empty rs reset');
        }
    }

    // Mutate one encoded frame and ensure untrusted decoder never throws TypeError / ReferenceError
    if (wireChunks.length > 0) {
        const mutated = JSON.parse(JSON.stringify(wireChunks[0].encoded));
        const mutKind = provider.consumeIntegralInRange(0, 4);
        if (mutKind === 0) {
            mutated.sb = 999999;
        } else if (mutKind === 1 && Array.isArray(mutated.sy) && mutated.sy.length > 0) {
            mutated.sy[0][0] = 0;
        } else if (mutKind === 2 && Array.isArray(mutated.sy) && mutated.sy.length > 0) {
            mutated.sy[0][1] = mutated.sy[0][0];
        } else if (mutKind === 3 && Array.isArray(mutated.e) && mutated.e.length > 0) {
            mutated.e[0] = [provider.consumeIntegralInRange(-2, 20)];
        } else {
            mutated.st = [1, 2];
        }
        runUntrustedWireFuzz(() => {
            decodeReplayFrame(mutated, createReplayDecodeContext());
        });
    }

    resetReplayDecodeContext(decodeCtx);
    const reverseOrder = provider.consumeBoolean() ? [...wireChunks].reverse() : wireChunks;
    let ingestedTotal = 0;
    for (const item of reverseOrder) {
        const ready = ingestContiguousReplayFrame(item.encoded, decodeCtx);
        ingestedTotal += ready.length;
    }
    if (ingestedTotal !== wireChunks.length) {
        throw new Error(`Expected ${wireChunks.length} ingested contiguous chunks, got ${ingestedTotal}`);
    }

    // 4. Compactor kernel trajectory, loop, transition & snapshot seed fuzzing
    const kernel = createCompactorKernel();
    let kTime = 0;
    const batchCount = provider.consumeIntegralInRange(1, 5);
    for (let b = 0; b < batchCount; b++) {
        const items = [];
        const itemCount = provider.consumeIntegralInRange(1, 6);
        for (let i = 0; i < itemCount; i++) {
            kTime += provider.consumeIntegralInRange(0, 80);
            const targetId = provider.consumeIntegralInRange(1, 4);
            const op = provider.consumeIntegralInRange(0, 6);
            if (op === 0) {
                items.push({
                    kind: 'sample',
                    targetId,
                    timestamp: kTime,
                    opacity: `${provider.consumeIntegralInRange(0, 100) / 100}`,
                    transform: provider.pickValue(SAMPLE_TRANSFORMS),
                    x: provider.consumeIntegralInRange(-100, 600),
                    y: provider.consumeIntegralInRange(-100, 600)
                });
            } else if (op === 1) {
                items.push({
                    kind: 'transition',
                    targetId,
                    timestamp: kTime,
                    duration: provider.consumeIntegralInRange(16, 600),
                    easing: 'ease-out',
                    from: { opacity: '0', transform: provider.pickValue(SAMPLE_TRANSFORMS) },
                    to: { opacity: '1', transform: provider.pickValue(SAMPLE_TRANSFORMS) }
                });
            } else if (op === 2) {
                items.push({
                    kind: 'css-loop',
                    targetId,
                    timestamp: kTime,
                    periodMs: provider.consumeIntegralInRange(-10, 800),
                    alternate: provider.consumeBoolean(),
                    keyframes: [
                        { offset: 0, transform: 'rotate(0deg)' },
                        { offset: 1, transform: 'rotate(360deg)' }
                    ]
                });
            } else if (op === 3) {
                items.push({ kind: 'transition-end', targetId, timestamp: kTime });
            } else if (op === 4) {
                items.push({ kind: 'remove', targetId, timestamp: kTime });
            } else if (op === 5) {
                items.push({ kind: 'visibility-gap', timestamp: kTime });
            } else {
                items.push({
                    kind: 'patch',
                    patch: {
                        type: 'patch',
                        timestamp: kTime,
                        upserts: [],
                        moves: [{ id: targetId, x: provider.consumeIntegralInRange(0, 400) }],
                        removals: []
                    }
                });
            }
        }

        const res = kernel.ingest(items, kTime, b + 1);
        for (const ev of res.events) {
            if (!Number.isFinite(ev.timestamp)) {
                throw new Error('Non-finite timestamp emitted by compactor kernel');
            }
        }
    }

    const exported = kernel.exportState();
    const hydrated = createCompactorKernel(exported);
    const flushed = hydrated.flushAll(kTime + 500);
    for (const ev of flushed.events) {
        if (!Number.isFinite(ev.timestamp)) {
            throw new Error('Non-finite timestamp emitted on hydrated compactor flushAll');
        }
    }
};
