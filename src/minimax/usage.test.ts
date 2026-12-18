import { afterEach, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    fetchMiniMaxLimits,
    mergeMiniMaxOAuthIntoConfig,
    parseMiniMaxConfig,
    scanMiniMaxUniqueUserId,
    usageToLimitResult,
    workspaceToLimitResult,
} from './usage.ts';

const originalFetch = globalThis.fetch;
const accessToken = `header.${Buffer.from(JSON.stringify({ user: { id: 'account-id' } })).toString('base64url')}.signature`;
afterEach(() => {
    globalThis.fetch = originalFetch;
});

it('maps MiniMax Code 5-hour and weekly quota fields', () => {
    const result = usageToLimitResult({
        model_remains: [
            {
                current_interval_remaining_percent: 48.4,
                current_weekly_remaining_percent: 75,
                end_time: 1_800_000_000,
                interval_boost_permille: 500,
                weekly_boost_permille: 1_000,
                weekly_end_time: 1_800_400_000,
            },
        ],
    });

    expect(result).toEqual({
        expires: '2027-01-19T23:06:40.000Z',
        models: {
            'minimax-5-hour': {
                displayName: '5-hour quota',
                limit: 50,
                percentage: 48,
                resetTime: '2027-01-15T08:00:00.000Z',
                used: 26,
            },
            'minimax-weekly': {
                displayName: 'Weekly quota',
                limit: 100,
                percentage: 75,
                resetTime: '2027-01-19T23:06:40.000Z',
                used: 25,
            },
        },
        ok: true,
        tier: 'MiniMax Code',
    });
});

it('maps unlimited MiniMax quota windows', () => {
    const result = usageToLimitResult({
        model_remains: [
            {
                current_interval_remaining_percent: 0,
                current_interval_status: 3,
                current_weekly_remaining_percent: 0,
                current_weekly_status: 3,
            },
        ],
    });

    expect(result).toEqual({
        expires: '',
        models: {
            'minimax-5-hour': {
                detail: 'Unlimited',
                displayName: '5-hour quota',
                percentage: 100,
                resetTime: '',
            },
            'minimax-weekly': {
                detail: 'Unlimited',
                displayName: 'Weekly quota',
                percentage: 100,
                resetTime: '',
            },
        },
        ok: true,
        tier: 'MiniMax Code',
    });
});

it('treats MiniMax non-plan access as valid without inventing a numeric quota', () => {
    const result = usageToLimitResult({
        base_resp: {
            status_code: 2062,
            status_msg: 'no active token plan subscription',
        },
    });

    expect(result).toEqual({
        expires: '',
        models: {
            'minimax-free-access': {
                detail: 'MiniMax does not report a numeric allowance for non-plan access',
                displayName: 'Free / non-plan access',
                percentage: 100,
                resetTime: '',
            },
        },
        ok: true,
        tier: 'MiniMax Code · no token plan',
    });
});

it('maps the commerce credit balance as a numeric credit limit', () => {
    expect(
        workspaceToLimitResult({
            creditBalance: 0,
            hasTokenPlan: false,
        }),
    ).toEqual({
        expires: '',
        models: {
            'minimax-credits': {
                detail: 'Credit: 0',
                displayName: 'Credits',
                percentage: 100,
                resetTime: '',
            },
        },
        ok: true,
        tier: 'MiniMax Code · free access',
    });
});

it('rejects invalid or incomplete MiniMax config JSON', () => {
    expect(parseMiniMaxConfig('{')).toBeNull();
    expect(parseMiniMaxConfig('{}')).toBeNull();
    expect(parseMiniMaxConfig(JSON.stringify({ tokens: { accessToken: 'opaque' } }))).toBeNull();
    expect(parseMiniMaxConfig(JSON.stringify({ tokens: { accessToken: `${accessToken}.extra` } }))).toBeNull();
    expect(
        parseMiniMaxConfig(
            JSON.stringify({
                tokens: { accessToken: `header.${Buffer.from([0xc3, 0x28]).toString('base64url')}.sig` },
            }),
        ),
    ).toBeNull();
    for (const payload of [null, false, 1, 'text', [], { user: null }]) {
        const malformedToken = `header.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.signature`;
        expect(parseMiniMaxConfig(JSON.stringify({ tokens: { accessToken: malformedToken } }))).toBeNull();
    }
    expect(parseMiniMaxConfig(JSON.stringify({ tokens: { accessToken, refreshToken: 123 } }))).toBeNull();
    expect(parseMiniMaxConfig(JSON.stringify({ tokens: { accessToken, refreshToken: 'legacy' } }))).not.toBeNull();
    expect(parseMiniMaxConfig(JSON.stringify({ tokens: { accessToken } }))).not.toBeNull();
    expect(
        parseMiniMaxConfig(
            JSON.stringify({
                config: { language: 'en' },
                localStorageConfig: {},
                sharedUser: { realUserID: '482492791036829701', userID: 'egKjVQKo46y6' },
                tokens: { accessToken: 'opaque-oauth-token', refreshToken: 'opaque-refresh' },
                user: {},
            }),
        ),
    ).not.toBeNull();
    expect(
        parseMiniMaxConfig(
            JSON.stringify({
                sharedUser: { userID: 'egKjVQKo46y6' },
                tokens: {},
            }),
        ),
    ).toBeNull();
});

it('merges MiniMax oauth sidecar tokens into the desktop config shape', () => {
    const merged = mergeMiniMaxOAuthIntoConfig(
        JSON.stringify({
            sharedUser: { realUserID: '482492791036829701', userID: 'egKjVQKo46y6' },
            tokens: {},
            user: {},
        }),
        {
            accessToken: 'opaque-oauth-token',
            expiresAtMs: 1_800_000_000_000,
            generation: 1,
            loginEpoch: 'epoch-1',
            refreshToken: 'opaque-refresh',
            tokenType: 'Bearer',
        },
    );
    expect(parseMiniMaxConfig(merged)).toMatchObject({
        sharedUser: { userID: 'egKjVQKo46y6' },
        tokens: {
            accessToken: 'opaque-oauth-token',
            refreshToken: 'opaque-refresh',
        },
    });
});

it('omits non-finite MiniMax quota values', () => {
    const result = usageToLimitResult({
        model_remains: [
            {
                current_interval_remaining_percent: Number.POSITIVE_INFINITY,
                current_weekly_remaining_percent: 55,
                interval_boost_permille: Number.NaN,
                weekly_boost_permille: Number.POSITIVE_INFINITY,
            },
        ],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
        expect(result.models['minimax-5-hour']).toBeUndefined();
        expect(result.models['minimax-weekly']).toEqual({
            displayName: 'Weekly quota',
            percentage: 55,
            resetTime: '',
        });
    }
});

it('omits invented MiniMax usage totals when boost data is absent', () => {
    const result = usageToLimitResult({
        model_remains: [{ current_interval_remaining_percent: 40 }],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
        expect(result.models['minimax-5-hour']).toEqual({
            displayName: '5-hour quota',
            percentage: 40,
            resetTime: '',
        });
    }
});

it('normalizes hostile MiniMax provider status messages', () => {
    expect(usageToLimitResult({ base_resp: { status_code: 1, status_msg: { secret: true } } })).toEqual({
        error: 'MiniMax usage request was rejected',
        ok: false,
    });
});

it('requires a non-empty string MiniMax agent identity', async () => {
    let requests = 0;
    globalThis.fetch = (async () => {
        requests += 1;
        return Response.json({ data: { userInfo: { realUserID: { secret: true } } } });
    }) as unknown as typeof fetch;

    expect(await fetchMiniMaxLimits({ tokens: { accessToken } })).toEqual({
        error: 'Saved MiniMax access token has no readable user identity',
        ok: false,
    });
    expect(requests).toBe(1);
});

it('fetches MiniMax plan membership and usage concurrently', async () => {
    const started = new Set<string>();
    const signedTimes: Array<[string, string]> = [];
    let releaseRequests = () => {};
    let markConcurrent = () => {};
    const gate = new Promise<void>((resolve) => {
        releaseRequests = resolve;
    });
    const concurrent = new Promise<void>((resolve) => {
        markConcurrent = resolve;
    });
    const waitForPeer = async (name: string, payload: unknown) => {
        started.add(name);
        if (started.size === 2) {
            markConcurrent();
        }
        await gate;
        return Response.json(payload);
    };
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const path = url.pathname;
        if (path.endsWith('/matrix/api/v1/commerce/get_membership_info')) {
            const headers = new Headers(init?.headers);
            signedTimes.push([url.searchParams.get('unix') ?? '', headers.get('x-timestamp') ?? '']);
        }
        if (path.endsWith('/v1/api/user/info')) {
            return Response.json({ data: { userInfo: { realUserID: 'real-user' } } });
        }
        if (path.endsWith('/matrix/api/v1/user/get_user_extra_info')) {
            return Response.json({ workspaces: [{ has_token_plan: true, selected: true }] });
        }
        if (path.endsWith('/matrix/api/v1/commerce/get_membership_info')) {
            return waitForPeer('membership', { op_credit_summary: { total_remaining_amount: 10 } });
        }
        if (path.endsWith('/v1/api/openplatform/coding_plan/remains')) {
            return waitForPeer('usage', {
                model_remains: [{ current_interval_remaining_percent: 50, interval_boost_permille: 100 }],
            });
        }
        return new Response('', { status: 404 });
    }) as typeof fetch;

    const resultPromise = fetchMiniMaxLimits({ tokens: { accessToken } });
    try {
        await Promise.race([
            concurrent,
            Bun.sleep(250).then(() => {
                throw new Error('MiniMax plan requests did not start concurrently');
            }),
        ]);
        expect([...started].sort()).toEqual(['membership', 'usage']);
    } finally {
        releaseRequests();
    }
    expect((await resultPromise).ok).toBe(true);
    expect(signedTimes.length).toBe(1);
    expect(signedTimes.every(([unix, header]) => unix && header && Number(unix) === Number(header) * 1_000)).toBe(true);
});

it('reuses a resolved MiniMax identity for limits and skips account identity lookup', async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        calls.push(url.pathname);
        expect(url.pathname.endsWith('/v1/api/user/info')).toBe(false);
        if (url.pathname.endsWith('/matrix/api/v1/user/get_user_extra_info')) {
            expect(url.searchParams.get('user_id')).toBe('real-user');
            return Response.json({ workspaces: [{ has_token_plan: false, selected: true }] });
        }
        if (url.pathname.endsWith('/matrix/api/v1/commerce/get_membership_info')) {
            return Response.json({ op_credit_summary: { total_remaining_amount: 10 } });
        }
        return new Response('', { status: 500 });
    }) as typeof fetch;

    expect(await fetchMiniMaxLimits({ tokens: { accessToken } }, { realUserId: 'real-user' })).toMatchObject({
        ok: true,
    });
    expect(calls).toHaveLength(2);
});

it('falls back once from a stale supplied MiniMax identity while fetching limits', async () => {
    const calls = { identity: 0, state: 0 };
    const resolved: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/v1/api/user/info')) {
            calls.identity += 1;
            return Response.json({ data: { userInfo: { realUserID: 'fresh-real-user' } } });
        }
        if (url.pathname.endsWith('/matrix/api/v1/user/get_user_extra_info')) {
            calls.state += 1;
            return url.searchParams.get('user_id') === 'stale-real-user'
                ? new Response('', { status: 400 })
                : Response.json({ workspaces: [{ has_token_plan: false, selected: true }] });
        }
        if (url.pathname.endsWith('/matrix/api/v1/commerce/get_membership_info')) {
            return Response.json({ op_credit_summary: { total_remaining_amount: 10 } });
        }
        return new Response('', { status: 500 });
    }) as typeof fetch;

    const result = await fetchMiniMaxLimits(
        { tokens: { accessToken } },
        {
            onRealUserIdResolved: (realUserId) => {
                resolved.push(realUserId);
            },
            realUserId: 'stale-real-user',
        },
    );

    expect(result.ok).toBe(true);
    expect(calls).toEqual({ identity: 1, state: 2 });
    expect(resolved).toEqual(['fresh-real-user']);
});

it('retries MiniMax limits after an account-state base response rejection', async () => {
    const calls = { identity: 0, state: 0 };
    globalThis.fetch = (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/v1/api/user/info')) {
            calls.identity += 1;
            return Response.json({ data: { userInfo: { realUserID: 'fresh-real-user' } } });
        }
        if (url.pathname.endsWith('/matrix/api/v1/user/get_user_extra_info')) {
            calls.state += 1;
            return url.searchParams.get('user_id') === 'stale-real-user'
                ? Response.json({ base_resp: { status_code: 1001, status_msg: 'stale identity' } })
                : Response.json({ workspaces: [{ has_token_plan: false, selected: true }] });
        }
        if (url.pathname.endsWith('/matrix/api/v1/commerce/get_membership_info')) {
            return Response.json({ op_credit_summary: { total_remaining_amount: 10 } });
        }
        return new Response('', { status: 500 });
    }) as typeof fetch;

    const result = await fetchMiniMaxLimits({ tokens: { accessToken } }, { realUserId: 'stale-real-user' });

    expect(result.ok).toBe(true);
    expect(calls).toEqual({ identity: 1, state: 2 });
});

it('cancels a MiniMax LevelDB stream after finding the UUID across chunks', async () => {
    const uuid = '12345678-1234-4234-8234-123456789abc';
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
        cancel: () => {
            cancelled = true;
        },
        start: (controller) => {
            controller.enqueue(Buffer.from('prefix UNI'));
            controller.enqueue(Buffer.from(`QUE payload ${uuid} trailing`));
        },
    });

    expect(await scanMiniMaxUniqueUserId(stream)).toBe(uuid);
    expect(cancelled).toBe(true);
});

it('cancels a MiniMax LevelDB stream at its per-file scan ceiling', async () => {
    let cancelled = false;
    const uuid = '12345678-1234-4234-8234-123456789abc';
    const stream = new ReadableStream<Uint8Array>({
        cancel: () => {
            cancelled = true;
        },
        start: (controller) => {
            controller.enqueue(Buffer.from('1234'));
            controller.enqueue(Buffer.from(`UNIQUE ${uuid}`));
        },
    });

    expect(await scanMiniMaxUniqueUserId(stream, 5)).toBe('');
    expect(cancelled).toBe(true);
    await expect(scanMiniMaxUniqueUserId(new ReadableStream(), -1)).rejects.toThrow(
        'MiniMax LevelDB scan byte limit must be a non-negative safe integer',
    );
});

it('coalesces MiniMax UUID scans and caches empty discovery until explicitly cleared', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dondo-minimax-uuid-test-'));
    const storagePath = join(dir, 'leveldb');
    const script = `
        const { mkdir, rm } = await import('node:fs/promises');
        const { join } = await import('node:path');
        const storagePath = process.env.MINIMAX_LOCAL_STORAGE_PATH;
        await mkdir(storagePath, { recursive: true });
        const usage = await import('./src/minimax/usage.ts');
        const first = await usage.miniMaxUniqueUserId();
        const target = join(storagePath, '000001.ldb');
        const uuid = '12345678-1234-4234-8234-123456789abc';
        await Bun.write(target, 'prefix UNIQUE value ' + uuid + ' suffix');
        const originalFile = Bun.file;
        let streams = 0;
        Bun.file = ((input, options) => {
            const file = options === undefined ? originalFile(input) : originalFile(input, options);
            if (String(input) !== target) return file;
            return new Proxy(file, {
                get(current, property) {
                    if (property === 'stream') return () => { streams += 1; return current.stream(); };
                    const value = Reflect.get(current, property, current);
                    return typeof value === 'function' ? value.bind(current) : value;
                },
            });
        });
        const values = await Promise.all([
            usage.miniMaxUniqueUserId(),
            usage.miniMaxUniqueUserId(),
            usage.miniMaxUniqueUserId(),
        ]);
        usage.clearMiniMaxUniqueUserIdCache();
        const discovered = await Promise.all([
            usage.miniMaxUniqueUserId(),
            usage.miniMaxUniqueUserId(),
            usage.miniMaxUniqueUserId(),
        ]);
        await rm(target, { force: true });
        const cached = await usage.miniMaxUniqueUserId();
        console.log(JSON.stringify({ cached, discovered, first, streams, values }));
    `;
    try {
        const proc = Bun.spawn([process.execPath, '--eval', script], {
            cwd: process.cwd(),
            env: { ...process.env, MINIMAX_LOCAL_STORAGE_PATH: storagePath, MINIMAX_UUID: '' },
            stderr: 'pipe',
            stdout: 'pipe',
        });
        const [exitCode, stdout, stderr] = await Promise.all([
            proc.exited,
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
        ]);
        if (exitCode !== 0) {
            throw new Error(stderr);
        }
        expect(JSON.parse(stdout)).toEqual({
            cached: '12345678-1234-4234-8234-123456789abc',
            discovered: Array(3).fill('12345678-1234-4234-8234-123456789abc'),
            first: '',
            streams: 1,
            values: Array(3).fill(''),
        });
    } finally {
        await rm(dir, { force: true, recursive: true });
    }
});

it('bounds MiniMax UUID discovery to the newest 64 LevelDB files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dondo-minimax-uuid-bound-test-'));
    const storagePath = join(dir, 'leveldb');
    const script = `
        const { mkdir } = await import('node:fs/promises');
        const { join } = await import('node:path');
        const storagePath = process.env.MINIMAX_LOCAL_STORAGE_PATH;
        await mkdir(storagePath, { recursive: true });
        for (let index = 0; index < 70; index += 1) {
            const content = index === 0
                ? 'UNIQUE 12345678-1234-4234-8234-123456789abc'
                : 'no identity';
            await Bun.write(join(storagePath, String(index).padStart(6, '0') + '.ldb'), content);
        }
        const { miniMaxUniqueUserId } = await import('./src/minimax/usage.ts');
        console.log(JSON.stringify({ value: await miniMaxUniqueUserId() }));
    `;
    try {
        const proc = Bun.spawn([process.execPath, '--eval', script], {
            cwd: process.cwd(),
            env: { ...process.env, MINIMAX_LOCAL_STORAGE_PATH: storagePath, MINIMAX_UUID: '' },
            stderr: 'pipe',
            stdout: 'pipe',
        });
        const [exitCode, stdout, stderr] = await Promise.all([
            proc.exited,
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
        ]);
        if (exitCode !== 0) {
            throw new Error(stderr);
        }
        expect(JSON.parse(stdout)).toEqual({ value: '' });
    } finally {
        await rm(dir, { force: true, recursive: true });
    }
});

it('bounds total MiniMax UUID discovery I/O across LevelDB files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dondo-minimax-uuid-total-bound-test-'));
    const storagePath = join(dir, 'leveldb');
    const script = `
        const { mkdir, truncate } = await import('node:fs/promises');
        const { join } = await import('node:path');
        const storagePath = process.env.MINIMAX_LOCAL_STORAGE_PATH;
        await mkdir(storagePath, { recursive: true });
        const uuid = '12345678-1234-4234-8234-123456789abc';
        for (let index = 1; index <= 5; index += 1) {
            const path = join(storagePath, String(index).padStart(6, '0') + '.ldb');
            await Bun.write(path, index === 1 ? 'UNIQUE ' + uuid : '');
            await truncate(path, 16 * 1024 * 1024);
        }
        const { miniMaxUniqueUserId } = await import('./src/minimax/usage.ts');
        console.log(JSON.stringify({ value: await miniMaxUniqueUserId() }));
    `;
    try {
        const proc = Bun.spawn([process.execPath, '--eval', script], {
            cwd: process.cwd(),
            env: { ...process.env, MINIMAX_LOCAL_STORAGE_PATH: storagePath, MINIMAX_UUID: '' },
            stderr: 'pipe',
            stdout: 'pipe',
        });
        const [exitCode, stdout, stderr] = await Promise.all([
            proc.exited,
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
        ]);
        if (exitCode !== 0) {
            throw new Error(stderr);
        }
        expect(JSON.parse(stdout)).toEqual({ value: '' });
    } finally {
        await rm(dir, { force: true, recursive: true });
    }
});

it('continues MiniMax UUID discovery after an unreadable newer LevelDB entry', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dondo-minimax-uuid-unreadable-test-'));
    const storagePath = join(dir, 'leveldb');
    const script = `
        const { mkdir } = await import('node:fs/promises');
        const { join } = await import('node:path');
        const storagePath = process.env.MINIMAX_LOCAL_STORAGE_PATH;
        await mkdir(storagePath, { recursive: true });
        const uuid = '12345678-1234-4234-8234-123456789abc';
        await Bun.write(join(storagePath, '000001.ldb'), 'UNIQUE ' + uuid);
        await mkdir(join(storagePath, '000002.ldb'));
        const { miniMaxUniqueUserId } = await import('./src/minimax/usage.ts');
        console.log(JSON.stringify({ value: await miniMaxUniqueUserId() }));
    `;
    try {
        const proc = Bun.spawn([process.execPath, '--eval', script], {
            cwd: process.cwd(),
            env: { ...process.env, MINIMAX_LOCAL_STORAGE_PATH: storagePath, MINIMAX_UUID: '' },
            stderr: 'pipe',
            stdout: 'pipe',
        });
        const [exitCode, stdout, stderr] = await Promise.all([
            proc.exited,
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
        ]);
        if (exitCode !== 0) {
            throw new Error(stderr);
        }
        expect(JSON.parse(stdout)).toEqual({ value: '12345678-1234-4234-8234-123456789abc' });
    } finally {
        await rm(dir, { force: true, recursive: true });
    }
});
