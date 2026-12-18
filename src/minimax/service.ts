import { rm } from 'node:fs/promises';
import {
    boundedMap,
    CORRUPTED_ACCOUNT_ERROR,
    selectRefreshEntries,
    sortAccountEntries,
    stateVersion,
} from '../account-state.ts';
import { createAsyncQueue } from '../async-queue.ts';
import { MINIMAX_CONFIG_PATH, VAULT_PATH } from '../config.ts';
import { type CycleNextResult, type CycleSkipReporter, cycleNext, isUnavailableAccountError } from '../cycle.ts';
import { assertAccountKey, cleanLimitError, isPublicError, publicError } from '../errors.ts';
import { withPlatformMutationLock } from '../mutation-lock.ts';
import { readBoundedLocalText, writePrivateFile } from '../storage/file.ts';
import { readVaultSection, updateVaultSection } from '../storage/vault.ts';
import type { LimitResult, MinimaxSnapshot, MinimaxVault } from '../types.ts';
import {
    fetchMiniMaxLimits,
    hydrateMiniMaxConfig,
    type MiniMaxConfig,
    miniMaxConfigIdentity,
    parseMiniMaxConfig,
    readMiniMaxOAuthSidecar,
    refreshMiniMaxConfig,
    resolveMiniMaxRealUserId,
    restoreMiniMaxOAuthSidecar,
    writeMiniMaxOAuthSidecar,
} from './usage.ts';

type MiniMaxLimitUpdate = {
    key: string;
    quota: LimitResult;
    realUserId?: string;
    sourceLimitVersion: string;
    sourceSnapshotVersion: string;
};

const queueMiniMaxCycle = createAsyncQueue();

const liveConfig = async () => {
    const text = (await readBoundedLocalText(MINIMAX_CONFIG_PATH)) ?? '';
    return text ? await hydrateMiniMaxConfig(text) : '';
};

const parseConfig = (config: string) => {
    return parseMiniMaxConfig(config);
};

const identity = (config: MiniMaxConfig | null) => (config ? miniMaxConfigIdentity(config) : '');

const isSameConfig = (a: MiniMaxConfig | null, b: MiniMaxConfig | null) => {
    const aIdentity = identity(a);
    const bIdentity = identity(b);
    return Boolean(aIdentity && bIdentity && aIdentity === bIdentity);
};

const isReadableSnapshot = (snapshot: MinimaxSnapshot) => parseConfig(snapshot.config) !== null;

const assertReadableAccount = (section: MinimaxVault, key: string) => {
    if (section.corruptions?.[key]) {
        throw publicError(409, CORRUPTED_ACCOUNT_ERROR);
    }
    const snapshot = section.data[key];
    if (!snapshot) {
        throw publicError(404, `No MiniMax config named ${key}`);
    }
    if (!isReadableSnapshot(snapshot)) {
        throw publicError(409, CORRUPTED_ACCOUNT_ERROR);
    }
    return snapshot;
};

const fetchMiniMaxLimitUpdates = async (section: MinimaxVault, force: boolean, targetKey?: string) => {
    if (targetKey) {
        assertReadableAccount(section, targetKey);
    }
    const readableData = Object.fromEntries(
        Object.entries(section.data).filter(([, snapshot]) => isReadableSnapshot(snapshot)),
    );
    const selected = selectRefreshEntries(readableData, section.limits, targetKey ? { force, targetKey } : { force });
    return boundedMap(selected, async ([key, selectedSnapshot]): Promise<MiniMaxLimitUpdate> => {
        let snapshot = selectedSnapshot;
        let realUserId: string | undefined;
        const quota = await (async () => {
            snapshot = await withPlatformMutationLock('minimax', () => refreshMinimaxSnapshot(key));
            return fetchMiniMaxLimits(parseConfig(snapshot.config) as MiniMaxConfig, {
                onRealUserIdResolved: (resolved) => {
                    realUserId = resolved;
                },
                ...(snapshot.realUserId ? { realUserId: snapshot.realUserId } : {}),
            });
        })().catch((error) => cleanLimitError(error));
        return {
            key,
            quota,
            ...(realUserId ? { realUserId } : {}),
            sourceLimitVersion: stateVersion(
                stateVersion(snapshot) === stateVersion(selectedSnapshot) ? (section.limits[key] ?? null) : null,
            ),
            sourceSnapshotVersion: stateVersion(snapshot),
        };
    });
};

const saveMinimaxMutation = async (key: string) => {
    const safeKey = assertAccountKey(key);
    const config = await readBoundedLocalText(MINIMAX_CONFIG_PATH);
    if (config === null) {
        throw publicError(404, `${MINIMAX_CONFIG_PATH} does not exist`);
    }
    if (!config.trim()) {
        throw publicError(400, `${MINIMAX_CONFIG_PATH} is empty`);
    }
    const hydrated = await hydrateMiniMaxConfig(config);
    const parsedConfig = parseConfig(hydrated);
    if (!parsedConfig) {
        throw publicError(400, `${MINIMAX_CONFIG_PATH} is not valid MiniMax config JSON`);
    }
    const resolvedRealUserId = await resolveMiniMaxRealUserId(parsedConfig).catch(() => undefined);

    await updateVaultSection('minimax', (section) => {
        const existing = section.data[safeKey];
        if (section.corruptions?.[safeKey] || (existing && !isReadableSnapshot(existing))) {
            throw publicError(409, CORRUPTED_ACCOUNT_ERROR);
        }
        const now = new Date().toISOString();
        section.data[safeKey] = {
            config: hydrated,
            createdAt: existing?.createdAt ?? now,
            ...(resolvedRealUserId
                ? { realUserId: resolvedRealUserId }
                : existing?.realUserId && identity(parseConfig(existing.config)) === identity(parsedConfig)
                  ? { realUserId: existing.realUserId }
                  : {}),
            updatedAt: now,
        };
        delete section.limits[safeKey];
        return { result: undefined };
    });
};

export const saveMinimax = async (key: string) =>
    queueMiniMaxCycle(() => withPlatformMutationLock('minimax', () => saveMinimaxMutation(key)));

type MiniMaxCandidate = {
    config: MiniMaxConfig;
    key: string;
    snapshot: MinimaxSnapshot;
};

const readMinimaxCandidate = async (key: string): Promise<MiniMaxCandidate> => {
    const safeKey = assertAccountKey(key);
    const snapshot = await refreshMinimaxSnapshot(safeKey);
    return { config: parseConfig(snapshot.config) as MiniMaxConfig, key: safeKey, snapshot };
};

// Call under the platform lock; persist rotated refresh tokens before any later request can fail.
const refreshMinimaxSnapshot = async (key: string) => {
    const snapshot = assertReadableAccount(await readVaultSection('minimax'), key);
    const parsed = parseConfig(snapshot.config) as MiniMaxConfig;
    const refreshed = await refreshMiniMaxConfig(parsed);
    if (stateVersion(parsed) === stateVersion(refreshed)) {
        return snapshot;
    }
    const savedSnapshot = await updateVaultSection('minimax', (section) => {
        for (const [label, saved] of Object.entries(section.data)) {
            const config = parseConfig(saved.config);
            if (config?.tokens.accessToken !== parsed.tokens.accessToken) {
                continue;
            }
            saved.config = JSON.stringify({ ...config, tokens: refreshed.tokens });
            saved.updatedAt = new Date().toISOString();
            delete section.limits[label];
        }
        return { result: assertReadableAccount(section, key) };
    });
    const live = parseConfig(await liveConfig());
    if (
        refreshed.tokens.loginEpoch &&
        live?.tokens.loginEpoch === refreshed.tokens.loginEpoch &&
        Number(live.tokens.generation) < Number(refreshed.tokens.generation)
    ) {
        await writeMiniMaxOAuthSidecar(refreshed);
    }
    return savedSnapshot;
};

const persistMinimaxCandidate = async ({ config, key, snapshot }: MiniMaxCandidate) => {
    const current = assertReadableAccount(await readVaultSection('minimax'), key);
    if (current.config !== snapshot.config || current.updatedAt !== snapshot.updatedAt) {
        throw publicError(409, 'Saved MiniMax account changed while it was being validated. Try loading it again.');
    }
    const previousLiveConfig = await readBoundedLocalText(MINIMAX_CONFIG_PATH);
    const hasOAuthTokens = Boolean(config.tokens.refreshToken?.trim());
    const previousOAuth = hasOAuthTokens ? await readMiniMaxOAuthSidecar() : { credential: null, state: null };
    let wroteOAuth = false;
    try {
        if (hasOAuthTokens) {
            wroteOAuth = true;
            await writeMiniMaxOAuthSidecar(config);
        }
        await writePrivateFile(MINIMAX_CONFIG_PATH, snapshot.config);
    } catch (error) {
        let rollbackFailed = false;
        try {
            if (previousLiveConfig === null) {
                await rm(MINIMAX_CONFIG_PATH, { force: true });
            } else {
                await writePrivateFile(MINIMAX_CONFIG_PATH, previousLiveConfig);
            }
        } catch {
            rollbackFailed = true;
        }
        if (wroteOAuth) {
            try {
                await restoreMiniMaxOAuthSidecar(previousOAuth);
            } catch {
                rollbackFailed = true;
            }
        }
        if (rollbackFailed) {
            throw publicError(500, 'MiniMax account load failed and rollback was incomplete');
        }
        throw error;
    }
};

const loadMinimaxMutation = async (key: string, allowIdentityServiceFailure = false) => {
    const candidate = await readMinimaxCandidate(key);
    await resolveMiniMaxRealUserId(candidate.config).catch((error: unknown) => {
        if (!allowIdentityServiceFailure || !isPublicError(error) || error.status !== 502) {
            throw error;
        }
    });
    await persistMinimaxCandidate(candidate);
};

export const loadMinimax = async (key: string) =>
    queueMiniMaxCycle(() => withPlatformMutationLock('minimax', () => loadMinimaxMutation(key)));

export const cycleNextMinimax = async (options: { onSkip?: CycleSkipReporter } = {}): Promise<CycleNextResult> =>
    queueMiniMaxCycle(() =>
        withPlatformMutationLock('minimax', async () => {
            const section = await readVaultSection('minimax');
            const activeIdentity = identity(parseConfig(await liveConfig().catch(() => '')));
            const activeKey = Object.entries(section.data)
                .filter(([, snapshot]) => activeIdentity && identity(parseConfig(snapshot.config)) === activeIdentity)
                .map(([key]) => key)
                .sort((left, right) => left.localeCompare(right, 'en'))[0];
            return cycleNext({
                activeKey,
                candidateKeys: [...Object.keys(section.data), ...Object.keys(section.corruptions ?? {})],
                isUnavailable: (error) =>
                    isUnavailableAccountError(error) || (isPublicError(error) && error.status === 401),
                load: (key) => loadMinimaxMutation(key, true),
                noAvailableMessage: 'No saved MiniMax account could be loaded',
                onSkip: options.onSkip,
            });
        }),
    );

const deleteMinimaxMutation = async (key: string) => {
    const safeKey = assertAccountKey(key);
    await updateVaultSection('minimax', (section) => {
        if (!section.data[safeKey] && !section.corruptions?.[safeKey]) {
            throw publicError(404, `No MiniMax config named ${safeKey}`);
        }
        delete section.data[safeKey];
        delete section.limits[safeKey];
        if (section.corruptions) {
            delete section.corruptions[safeKey];
        }
        return { result: undefined };
    });
};

export const deleteMinimax = async (key: string) =>
    queueMiniMaxCycle(() => withPlatformMutationLock('minimax', () => deleteMinimaxMutation(key)));

const applyMiniMaxLimitUpdate = (section: MinimaxVault, update: MiniMaxLimitUpdate) => {
    const saved = section.data[update.key];
    if (
        !saved ||
        stateVersion(saved) !== update.sourceSnapshotVersion ||
        stateVersion(section.limits[update.key] ?? null) !== update.sourceLimitVersion
    ) {
        return false;
    }
    section.limits[update.key] = { fetchedAt: new Date().toISOString(), quota: update.quota };
    if (update.realUserId && saved.realUserId !== update.realUserId) {
        saved.realUserId = update.realUserId;
    }
    return true;
};

const persistMiniMaxLimitUpdates = async (updates: MiniMaxLimitUpdate[]) =>
    withPlatformMutationLock('minimax', () =>
        updateVaultSection('minimax', (current) => {
            let changed = false;
            for (const update of updates) {
                changed = applyMiniMaxLimitUpdate(current, update) || changed;
            }
            return { result: current, write: changed };
        }),
    );

const minimaxStateMutation = async (options: { refreshLimitKey?: string; refreshLimits?: boolean } = {}) => {
    const refreshLimitKey = options.refreshLimitKey ? assertAccountKey(options.refreshLimitKey) : undefined;
    const snapshot = await readVaultSection('minimax');
    const updates = await fetchMiniMaxLimitUpdates(snapshot, options.refreshLimits === true, refreshLimitKey);
    const section = updates.length === 0 ? snapshot : await persistMiniMaxLimitUpdates(updates);
    const activeConfig = parseConfig(await liveConfig().catch(() => ''));
    const parsedEntries = Object.entries(section.data).map(
        ([key, saved]) => [key, saved, parseConfig(saved.config)] as const,
    );
    const healthyEntries = parsedEntries
        .filter(([, , config]) => config !== null)
        .map(([key, saved, config]) => {
            const cached = section.limits[key];
            return {
                active: isSameConfig(activeConfig, config),
                key,
                limitUpdatedAt: cached?.fetchedAt ?? '',
                quota: cached?.quota ?? null,
                updatedAt: saved.updatedAt,
            };
        });
    const semanticCorruptions = parsedEntries.filter(([, , config]) => config === null).map(([key]) => key);
    const corruptedEntries = [...Object.keys(section.corruptions ?? {}), ...semanticCorruptions].map((key) => ({
        active: false,
        corrupted: true as const,
        error: CORRUPTED_ACCOUNT_ERROR,
        key,
        limitUpdatedAt: '',
        quota: null,
        updatedAt: '',
    }));

    return {
        configPath: MINIMAX_CONFIG_PATH,
        entries: sortAccountEntries([...healthyEntries, ...corruptedEntries]),
        vaultPath: VAULT_PATH,
    };
};

export const minimaxState = async (options: { refreshLimitKey?: string; refreshLimits?: boolean } = {}) =>
    minimaxStateMutation(options);
