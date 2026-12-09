import { supabase } from './supabase';

export const GLOBALAPP_BRIDGE_ENABLED_KEY = 'globalapp_bridge_enabled';
export const GLOBALAPP_BRIDGE_CONFIG_EVENT = 'globalapp-bridge-config-changed';
export const GLOBALAPP_AUTH_STATE_EVENT = 'globalapp-auth-state-changed';
export const GLOBALAPP_BRIDGE_STATUS_ID = 'bridge_v2';
export const GLOBALAPP_BRIDGE_OWNER_ID = 'bridge_owner';
export const GLOBALAPP_QUEUE_PENDING_STATUS = 'pending_v2';
export const GLOBALAPP_BRIDGE_SYNC_EVENT = 'RUN_GLOBALAPP_SYNC_V2';
export const GLOBALAPP_BRIDGE_OWNER_EVENT = 'BRIDGE_OWNER_CHANGED';

export interface GlobalappBridgeHostMeta {
    version: string;
    hostname: string;
    username: string;
    instanceId: string;
    ua?: string;
    disconnected?: boolean;
}

export async function getLocalBridgeHostMeta(): Promise<GlobalappBridgeHostMeta> {
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 100) : '';
    try {
        const electronAPI = typeof window !== 'undefined' ? (window as any).electronAPI : null;
        if (electronAPI?.getAppInfo) {
            const info = await electronAPI.getAppInfo();
            return {
                version: String(info?.version || ''),
                hostname: String(info?.hostname || ''),
                username: String(info?.username || ''),
                instanceId: String(info?.bridgeInstanceId || ''),
                ua
            };
        }
    } catch {
        // fallback
    }
    return { version: '', hostname: '', username: '', instanceId: '', ua };
}

export function parseBridgeStatusInfo(hostInfo?: string | null): GlobalappBridgeHostMeta {
    if (!hostInfo) return { version: '', hostname: '', username: '', instanceId: '' };
    try {
        const parsed = JSON.parse(hostInfo);
        if (parsed && typeof parsed === 'object') {
            return {
                version: String(parsed.version || ''),
                hostname: String(parsed.hostname || ''),
                username: String(parsed.username || ''),
                instanceId: String(parsed.instanceId || ''),
                ua: parsed.ua ? String(parsed.ua) : undefined,
                disconnected: Boolean(parsed.disconnected)
            };
        }
    } catch {
        // legacy UA string
    }
    return { version: '', hostname: '', username: '', instanceId: '', ua: hostInfo };
}

/** Claims exclusive ownership of the v2 GlobalApp bridge for this Electron PC and instructs any other v3.13.73+ PCs to turn OFF. */
export async function claimBridgeOwnership(): Promise<void> {
    const meta = await getLocalBridgeHostMeta();
    if (!meta.instanceId) return;
    try {
        await supabase.from('globalapp_bridge_status').upsert([
            {
                id: GLOBALAPP_BRIDGE_OWNER_ID,
                last_seen: new Date().toISOString(),
                host_info: JSON.stringify({
                    ownerInstanceId: meta.instanceId,
                    hostname: meta.hostname,
                    username: meta.username,
                    version: meta.version,
                    updated_at: new Date().toISOString()
                })
            },
            {
                id: GLOBALAPP_BRIDGE_STATUS_ID,
                last_seen: new Date().toISOString(),
                host_info: JSON.stringify(meta)
            }
        ], { onConflict: 'id' });
    } catch (err) {
        console.warn('[GlobalappBridge] Error reclamando ownership del puente:', err);
    }
    try {
        const channel = supabase.channel('globalapp-sync-bridge');
        await channel.send({
            type: 'broadcast',
            event: GLOBALAPP_BRIDGE_OWNER_EVENT,
            payload: { ownerInstanceId: meta.instanceId, hostname: meta.hostname }
        });
    } catch {
        // non-fatal
    }
}

/** Remotely disables all active v3.13.73+ GlobalApp bridge PCs so the operator can re-enable only the desired PC. */
export async function disconnectAllRemoteBridges(): Promise<void> {
    try {
        await supabase.from('globalapp_bridge_status').upsert([
            {
                id: GLOBALAPP_BRIDGE_OWNER_ID,
                last_seen: new Date().toISOString(),
                host_info: JSON.stringify({
                    ownerInstanceId: null,
                    cleared_at: new Date().toISOString()
                })
            },
            {
                id: GLOBALAPP_BRIDGE_STATUS_ID,
                last_seen: new Date(0).toISOString(),
                host_info: JSON.stringify({ disconnected: true })
            }
        ], { onConflict: 'id' });
    } catch (err) {
        console.warn('[GlobalappBridge] Error desconectando puentes remotos:', err);
    }
    try {
        const channel = supabase.channel('globalapp-sync-bridge');
        await channel.send({
            type: 'broadcast',
            event: GLOBALAPP_BRIDGE_OWNER_EVENT,
            payload: { ownerInstanceId: null }
        });
    } catch {
        // non-fatal
    }
}

export type GlobalappAuthStatus = 'ok' | 'auth_required';

const CLOUD_SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function normalizeTokenCookie(rawToken?: string | null): string | null {
    const clean = String(rawToken || '').trim();
    if (!clean) return null;
    return clean.startsWith('token=') ? clean : `token=${clean}`;
}

/** Persists a valid GlobalApp session cookie into globalapp_bridge_status (id='cloud_session') for Edge Function & Trípticos reuse. */
export async function saveGlobalappCloudSession(rawToken: string): Promise<void> {
    const cookie = normalizeTokenCookie(rawToken);
    if (!cookie) return;
    try {
        await supabase.from('globalapp_bridge_status').upsert({
            id: 'cloud_session',
            last_seen: new Date().toISOString(),
            host_info: JSON.stringify({ cookie })
        }, { onConflict: 'id' });
    } catch (err) {
        console.warn('[GlobalappSync] No se pudo guardar cloud_session:', err);
    }
}

/** Reads the persisted GlobalApp cloud_session cookie from Supabase if present and fresh. */
export async function getGlobalappCloudSessionCookie(): Promise<string | null> {
    try {
        const { data } = await supabase
            .from('globalapp_bridge_status')
            .select('last_seen, host_info')
            .eq('id', 'cloud_session')
            .maybeSingle();
        if (!data?.host_info || !data?.last_seen) return null;
        const ageMs = Date.now() - new Date(data.last_seen).getTime();
        if (isNaN(ageMs) || ageMs >= CLOUD_SESSION_MAX_AGE_MS) return null;
        const parsed = JSON.parse(data.host_info);
        return typeof parsed?.cookie === 'string' && parsed.cookie.startsWith('token=')
            ? parsed.cookie
            : null;
    } catch {
        return null;
    }
}

/** Updates GlobalApp interactive auth status in Supabase and notifies UI listeners. */
export async function setGlobalappAuthState(status: GlobalappAuthStatus, message?: string | null): Promise<void> {
    try {
        await supabase.from('globalapp_bridge_status').upsert({
            id: 'auth_state',
            last_seen: new Date().toISOString(),
            host_info: JSON.stringify({
                status,
                message: message || null,
                updated_at: new Date().toISOString()
            })
        }, { onConflict: 'id' });
    } catch (err) {
        console.warn('[GlobalappSync] No se pudo actualizar auth_state:', err);
    }
    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(GLOBALAPP_AUTH_STATE_EVENT, {
            detail: { status, message: message || null }
        }));
    }
}

/** Reads the current GlobalApp interactive auth status from Supabase. */
export async function getGlobalappAuthState(): Promise<{ status: GlobalappAuthStatus; message: string | null; lastSeen: string | null }> {
    try {
        const { data } = await supabase
            .from('globalapp_bridge_status')
            .select('last_seen, host_info')
            .eq('id', 'auth_state')
            .maybeSingle();
        if (!data?.host_info) {
            return { status: 'ok', message: null, lastSeen: data?.last_seen || null };
        }
        const parsed = JSON.parse(data.host_info);
        const status: GlobalappAuthStatus = parsed?.status === 'auth_required' ? 'auth_required' : 'ok';
        return {
            status,
            message: parsed?.message || null,
            lastSeen: data?.last_seen || null
        };
    } catch {
        return { status: 'ok', message: null, lastSeen: null };
    }
}

export interface GlobalappSessionEventRow {
    id: string;
    session_id: string | null;
    event_type: 'login_success' | 'session_reused' | 'session_expired' | 'challenge_shown' | 'login_failed';
    source: string;
    host_name: string | null;
    token_iat: string | null;
    token_exp: string | null;
    token_ttl_seconds: number | null;
    duration_seconds: number | null;
    detail: string | null;
    created_at: string;
}

export interface GlobalappDailyAuditStat {
    day: string;
    ok: number;
    errors: number;
    reused: number;
    newLogins: number;
    challengesOr429: number;
}

export interface GlobalappSessionStats {
    days: number;
    totalLogins: number;
    totalReused: number;
    totalChallenges: number;
    totalExpirations: number;
    totalFailures: number;
    reuseRatePct: number | null;
    challengeRatePct: number | null;
    avgDurationSec: number | null;
    minDurationSec: number | null;
    maxDurationSec: number | null;
    sampleCount: number;
    tokenTtlSec: number | null;
    currentTokenExp: string | null;
    currentSessionAgeSec: number | null;
    recentEvents: GlobalappSessionEventRow[];
    historicalDaily: GlobalappDailyAuditStat[];
}

/** Decodes iat/exp timestamps from a GlobalApp JWT cookie string without exposing the token secret. */
export function decodeGlobalappJwtMeta(rawToken?: string | null): {
    tokenIat: string | null;
    tokenExp: string | null;
    tokenTtlSeconds: number | null;
} {
    const clean = String(rawToken || '').replace(/^token=/, '').trim();
    const parts = clean.split('.');
    if (parts.length < 2) return { tokenIat: null, tokenExp: null, tokenTtlSeconds: null };
    try {
        let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        b64 += '='.repeat((4 - (b64.length % 4)) % 4);
        const payload = JSON.parse(atob(b64));
        const iat = typeof payload?.iat === 'number' && payload.iat > 0 ? payload.iat : null;
        const exp = typeof payload?.exp === 'number' && payload.exp > 0 ? payload.exp : null;
        return {
            tokenIat: iat ? new Date(iat * 1000).toISOString() : null,
            tokenExp: exp ? new Date(exp * 1000).toISOString() : null,
            tokenTtlSeconds: iat && exp && exp > iat ? Math.round(exp - iat) : null
        };
    } catch {
        return { tokenIat: null, tokenExp: null, tokenTtlSeconds: null };
    }
}

/** Persists session lifecycle telemetry returned by local Electron / Trípticos scrapers into globalapp_session_events. */
export async function recordGlobalappSessionTelemetry(
    res: any,
    source: 'electron' | 'tripticos'
): Promise<void> {
    const tel = res?.sessionTelemetry;
    if (!tel || typeof tel !== 'object') return;
    try {
        const rows: any[] = [];
        const jwtFallback = decodeGlobalappJwtMeta(res?.sessionToken || res?.session_token);
        const tokenIat = tel.tokenIat || jwtFallback.tokenIat || null;
        const tokenExp = tel.tokenExp || jwtFallback.tokenExp || null;
        const tokenTtlSeconds = typeof tel.tokenTtlSeconds === 'number'
            ? tel.tokenTtlSeconds
            : jwtFallback.tokenTtlSeconds;

        if (tel.previousSessionId && tel.outcome !== 'reused') {
            rows.push({
                session_id: String(tel.previousSessionId),
                event_type: 'session_expired',
                source,
                host_name: tel.hostName || null,
                duration_seconds: typeof tel.previousSessionDurationSeconds === 'number'
                    ? tel.previousSessionDurationSeconds
                    : (typeof tel.previousSessionElapsedSeconds === 'number' ? tel.previousSessionElapsedSeconds : null),
                detail: tel.outcome === 'challenge_required'
                    ? 'Sesión expiró y GlobalApp pidió verificación humana'
                    : 'Sesión anterior reemplazada por nuevo login'
            });
        }

        if (tel.hadChallenge) {
            rows.push({
                session_id: tel.sessionId ? String(tel.sessionId) : null,
                event_type: 'challenge_shown',
                source,
                host_name: tel.hostName || null,
                token_iat: tokenIat,
                token_exp: tokenExp,
                token_ttl_seconds: tokenTtlSeconds,
                detail: tel.detail || 'Verificación humana (checkbox) en login de GlobalApp'
            });
        }

        if (tel.outcome === 'reused') {
            rows.push({
                session_id: tel.sessionId ? String(tel.sessionId) : null,
                event_type: 'session_reused',
                source,
                host_name: tel.hostName || null,
                token_iat: tokenIat,
                token_exp: tokenExp,
                token_ttl_seconds: tokenTtlSeconds,
                duration_seconds: typeof tel.currentSessionAgeSeconds === 'number' ? tel.currentSessionAgeSeconds : null
            });
        } else if (tel.outcome === 'login_auto' || tel.outcome === 'login_manual') {
            rows.push({
                session_id: tel.sessionId ? String(tel.sessionId) : null,
                event_type: 'login_success',
                source,
                host_name: tel.hostName || null,
                token_iat: tokenIat,
                token_exp: tokenExp,
                token_ttl_seconds: tokenTtlSeconds,
                detail: tel.outcome === 'login_manual' ? 'Login completado manualmente en ventana visible' : 'Login automático sin verificación'
            });
        } else if (tel.outcome === 'login_failed') {
            rows.push({
                session_id: tel.sessionId ? String(tel.sessionId) : null,
                event_type: 'login_failed',
                source,
                host_name: tel.hostName || null,
                detail: tel.detail || 'Error de login en GlobalApp'
            });
        }

        if (rows.length > 0) {
            await supabase.from('globalapp_session_events').insert(rows);
        }
    } catch (err) {
        console.warn('[GlobalappSync] Error guardando telemetría de sesión:', err);
    }
}

/** Aggregates GlobalApp session lifetime, JWT TTL, reuse rate, challenge rate and historical daily summary. */
export async function fetchGlobalappSessionStats(days: number = 14): Promise<GlobalappSessionStats> {
    const sinceIso = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

    const [{ data: eventsData }, { data: auditData }, { data: cloudRow }] = await Promise.all([
        supabase
            .from('globalapp_session_events')
            .select('*')
            .gte('created_at', sinceIso)
            .order('created_at', { ascending: false })
            .limit(500),
        supabase
            .from('audit_logs')
            .select('created_at, action, meta')
            .in('action', ['SYNC_GLOBALAPP', 'SYNC_GLOBALAPP_ERROR'])
            .gte('created_at', sinceIso)
            .order('created_at', { ascending: false })
            .limit(400),
        supabase
            .from('globalapp_bridge_status')
            .select('last_seen, host_info')
            .eq('id', 'cloud_session')
            .maybeSingle()
    ]);

    const events = (eventsData || []) as GlobalappSessionEventRow[];

    let totalLogins = 0;
    let totalReused = 0;
    let totalChallenges = 0;
    let totalExpirations = 0;
    let totalFailures = 0;
    const durations: number[] = [];
    let tokenTtlSec: number | null = null;
    let currentTokenExp: string | null = null;

    // Decode live cloud_session token metadata if present
    if (cloudRow?.host_info) {
        try {
            const parsed = JSON.parse(cloudRow.host_info);
            if (parsed?.cookie) {
                const jwt = decodeGlobalappJwtMeta(parsed.cookie);
                if (jwt.tokenTtlSeconds) tokenTtlSec = jwt.tokenTtlSeconds;
                if (jwt.tokenExp) currentTokenExp = jwt.tokenExp;
            }
        } catch {
            // ignore
        }
    }

    // Track earliest/latest timestamps per session_id to derive durations when explicit duration_seconds is null
    const sessionBounds = new Map<string, { loginAt?: number; lastAliveAt?: number; expiredAt?: number }>();

    for (const ev of events) {
        if (ev.event_type === 'login_success') totalLogins++;
        else if (ev.event_type === 'session_reused') totalReused++;
        else if (ev.event_type === 'challenge_shown') totalChallenges++;
        else if (ev.event_type === 'session_expired') totalExpirations++;
        else if (ev.event_type === 'login_failed') totalFailures++;

        if (tokenTtlSec === null && typeof ev.token_ttl_seconds === 'number' && ev.token_ttl_seconds > 0) {
            tokenTtlSec = ev.token_ttl_seconds;
        }
        if (currentTokenExp === null && ev.token_exp && (ev.event_type === 'login_success' || ev.event_type === 'session_reused')) {
            currentTokenExp = ev.token_exp;
        }

        if (ev.event_type === 'session_expired' && typeof ev.duration_seconds === 'number' && ev.duration_seconds > 0) {
            durations.push(ev.duration_seconds);
        }

        if (ev.session_id) {
            const ts = new Date(ev.created_at).getTime();
            const cur = sessionBounds.get(ev.session_id) || {};
            if (ev.event_type === 'login_success') {
                cur.loginAt = cur.loginAt ? Math.min(cur.loginAt, ts) : ts;
            } else if (ev.event_type === 'session_reused') {
                cur.lastAliveAt = cur.lastAliveAt ? Math.max(cur.lastAliveAt, ts) : ts;
            } else if (ev.event_type === 'session_expired') {
                cur.expiredAt = cur.expiredAt ? Math.max(cur.expiredAt, ts) : ts;
            }
            sessionBounds.set(ev.session_id, cur);
        }
    }

    if (durations.length === 0) {
        for (const b of sessionBounds.values()) {
            const endTs = b.expiredAt || b.lastAliveAt;
            if (b.loginAt && endTs && endTs > b.loginAt) {
                durations.push(Math.round((endTs - b.loginAt) / 1000));
            }
        }
    }

    const avgDurationSec = durations.length > 0
        ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
        : null;
    const minDurationSec = durations.length > 0 ? Math.min(...durations) : null;
    const maxDurationSec = durations.length > 0 ? Math.max(...durations) : null;

    const latestLogin = events.find((e) => e.event_type === 'login_success');
    const currentSessionAgeSec = latestLogin
        ? Math.max(0, Math.round((Date.now() - new Date(latestLogin.created_at).getTime()) / 1000))
        : (cloudRow?.last_seen ? Math.max(0, Math.round((Date.now() - new Date(cloudRow.last_seen).getTime()) / 1000)) : null);

    const authTotal = totalReused + totalLogins;
    const reuseRatePct = authTotal > 0 ? Math.round((totalReused / authTotal) * 100) : null;
    const challengeDenominator = Math.max(totalLogins, totalChallenges);
    const challengeRatePct = challengeDenominator > 0 ? Math.round((totalChallenges / challengeDenominator) * 100) : null;

    // Aggregate daily history from audit_logs so user sees historical baseline immediately
    const dailyMap = new Map<string, GlobalappDailyAuditStat>();
    for (const row of (auditData || []) as any[]) {
        const dt = new Date(row.created_at);
        const arDay = dt.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
        const cur = dailyMap.get(arDay) || { day: arDay, ok: 0, errors: 0, reused: 0, newLogins: 0, challengesOr429: 0 };
        if (row.action === 'SYNC_GLOBALAPP') cur.ok++;
        else cur.errors++;

        const logText = Array.isArray(row.meta?.log_lines) ? row.meta.log_lines.join(' ') : '';
        const errText = String(row.meta?.error || '');
        if (/Sesión persistente activa|Sesión de GlobalApp reutilizada/i.test(logText)) cur.reused++;
        else if (/Iniciando sesión|Verificando sesión activa|login visible/i.test(logText)) cur.newLogins++;
        if (/verific|captcha|turnstile|429/i.test(errText)) cur.challengesOr429++;

        dailyMap.set(arDay, cur);
    }

    const historicalDaily = Array.from(dailyMap.values()).sort((a, b) => b.day.localeCompare(a.day));

    return {
        days,
        totalLogins,
        totalReused,
        totalChallenges,
        totalExpirations,
        totalFailures,
        reuseRatePct,
        challengeRatePct,
        avgDurationSec,
        minDurationSec,
        maxDurationSec,
        sampleCount: durations.length,
        tokenTtlSec,
        currentTokenExp,
        currentSessionAgeSec,
        recentEvents: events.slice(0, 15),
        historicalDaily
    };
}

/** Executes the local Electron GlobalApp scraper, attaching cloudSessionCookie and persisting any returned sessionToken/auth state. */
export async function runLocalGlobalappScraper(electronAPI: any, payload: any): Promise<any> {
    const cloudSessionCookie = payload?.cloudSessionCookie || (await getGlobalappCloudSessionCookie().catch(() => null));
    const enrichedPayload = cloudSessionCookie
        ? { ...payload, cloudSessionCookie }
        : payload;
    const res = await electronAPI.runGlobalappScraper(enrichedPayload);
    if (res?.success) {
        if (res.sessionToken) {
            await saveGlobalappCloudSession(res.sessionToken);
        }
        await setGlobalappAuthState('ok');
    } else if (res?.authRequired) {
        await setGlobalappAuthState('auth_required', res.error || 'GlobalApp requiere verificación manual.');
    }
    await recordGlobalappSessionTelemetry(res, 'electron');
    return res;
}

/** Opens a visible GlobalApp login window on this Electron PC so the operator can complete any human verification once and share the session. */
export async function triggerGlobalappInteractiveLogin(): Promise<{ success: boolean; mode?: string; sessionToken?: string; error?: string; authRequired?: boolean }> {
    const electronAPI = typeof window !== 'undefined' ? (window as any).electronAPI : null;
    if (!electronAPI?.runGlobalappScraper) {
        return { success: false, error: 'El inicio de sesión visible solo está disponible desde la app de escritorio.' };
    }
    // Preferir ventana Electron común (Turnstile rechaza el Chrome de Playwright).
    if (typeof electronAPI.globalappElectronLogin === 'function') {
        const res = await electronAPI.globalappElectronLogin();
        if (res?.success && res.sessionToken) {
            await saveGlobalappCloudSession(res.sessionToken);
            await setGlobalappAuthState('ok');
            const jwt = decodeGlobalappJwtMeta(res.sessionToken);
            await recordGlobalappSessionTelemetry({
                ...res,
                sessionTelemetry: { outcome: 'login_manual', hadChallenge: true, detail: 'Login en ventana Electron', ...jwt }
            }, 'electron');
        } else if (res?.authRequired) {
            await setGlobalappAuthState('auth_required', res.error || 'GlobalApp requiere ingreso manual.');
        }
        return res;
    }
    return runLocalGlobalappScraper(electronAPI, {
        surgeryId: 'manual-login',
        action: 'login',
        showBrowser: true,
        patientDni: '',
        patientName: ''
    });
}

/** Returns true only if this PC was explicitly enabled as a GlobalApp Electron bridge (defaults to OFF). */
export function isLocalGlobalappBridgeEnabled(): boolean {
    try {
        return typeof window !== 'undefined' && window.localStorage?.getItem(GLOBALAPP_BRIDGE_ENABLED_KEY) === 'true';
    } catch {
        return false;
    }
}

/** Persists the local GlobalApp bridge flag in localStorage + Electron app-config.json and notifies listeners. */
export async function setLocalGlobalappBridgeEnabled(enabled: boolean): Promise<void> {
    try {
        if (typeof window !== 'undefined' && window.localStorage) {
            window.localStorage.setItem(GLOBALAPP_BRIDGE_ENABLED_KEY, enabled ? 'true' : 'false');
        }
        const electronAPI = typeof window !== 'undefined' ? (window as any).electronAPI : null;
        if (electronAPI?.setAppPreference) {
            await electronAPI.setAppPreference('globalappBridgeEnabled', enabled);
        }
        if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent(GLOBALAPP_BRIDGE_CONFIG_EVENT, { detail: { enabled } }));
        }
    } catch (err) {
        console.warn('[GlobalappBridge] No se pudo guardar preferencia local:', err);
    }
}

/** Exclusively enables this Electron PC as the active GlobalApp bridge, or disables all remote bridges when turned off. */
export async function toggleExclusiveLocalGlobalappBridge(enabled: boolean): Promise<void> {
    if (enabled) {
        await claimBridgeOwnership();
    }
    await setLocalGlobalappBridgeEnabled(enabled);
    if (!enabled) {
        await disconnectAllRemoteBridges();
    }
}

/** Syncs localStorage with Electron app-config.json so the setting survives cache clears and dev/prod origins. */
export async function syncLocalGlobalappBridgeFromAppConfig(): Promise<boolean> {
    try {
        const electronAPI = typeof window !== 'undefined' ? (window as any).electronAPI : null;
        if (!electronAPI?.getAppPreference) {
            return isLocalGlobalappBridgeEnabled();
        }
        const pref = await electronAPI.getAppPreference('globalappBridgeEnabled');
        const enabled = pref === true;
        const prev = isLocalGlobalappBridgeEnabled();
        if (typeof window !== 'undefined' && window.localStorage) {
            window.localStorage.setItem(GLOBALAPP_BRIDGE_ENABLED_KEY, enabled ? 'true' : 'false');
        }
        if (prev !== enabled && typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent(GLOBALAPP_BRIDGE_CONFIG_EVENT, { detail: { enabled } }));
        }
        return enabled;
    } catch {
        return isLocalGlobalappBridgeEnabled();
    }
}

export interface GlobalappSyncPayload {
    surgeryId: string;
    action: 'start' | 'finish' | 'sync' | 'arco_en_c_only' | 'arco_en_c_revert';
    patientDni: string;
    patientName: string;
    surgeryDate: string; // YYYY-MM-DD
    startTime: string;   // HH:mm
    endTime: string;     // HH:mm
    orName: string;
    specialty: string;
    isAmbulatory: boolean;
    anesthesiaType: string;
    doctorName: string;
    doctorLicense?: string;
    anesthetistName?: string;
    anesthetistLicense?: string;
    ayudante1Name?: string;
    ayudante1License?: string;
    ayudante2Name?: string;
    ayudante2License?: string;
    anatomiaPatologica?: string;
    arcoEnC?: boolean;
    arcoEnCSynced?: boolean;
    triggerPac?: boolean;
    showBrowser?: boolean;
}

function addMinutesToHHmm(timeStr: string, minutesToAdd: number): string {
    if (!timeStr) return '09:00';
    const parts = timeStr.substring(0, 5).split(':').map(Number);
    if (parts.length < 2 || isNaN(parts[0]) || isNaN(parts[1])) return '09:00';
    const totalMinutes = (parts[0] * 60 + parts[1] + (minutesToAdd || 60)) % (24 * 60);
    const h = Math.floor(totalMinutes / 60).toString().padStart(2, '0');
    const m = (totalMinutes % 60).toString().padStart(2, '0');
    return `${h}:${m}`;
}

export async function buildGlobalappPayload(
    surgeryId: string,
    action: 'start' | 'finish' | 'sync' | 'arco_en_c_only' | 'arco_en_c_revert',
    showBrowser: boolean = false,
    overrides?: Partial<GlobalappSyncPayload>
): Promise<GlobalappSyncPayload | null> {
    try {
        // 1. Fetch complete surgery with patient, doctor, anesthesiologist, operating_room
        const { data: sx, error: sxError } = await supabase
            .from('surgeries')
            .select(`
                *,
                patient:patients(*),
                doctor:doctors!doctor_id(*),
                anesthesiologist:doctors!anesthesiologist_id(*),
                operating_room:operating_rooms!operating_room_id(*)
            `)
            .eq('id', surgeryId)
            .maybeSingle();

        if (sxError || !sx) {
            console.error('[GlobalappSync] Error obteniendo cirugía:', sxError);
            return null;
        }

        // 2. Fetch surgery_forms if exists
        const { data: form } = await supabase
            .from('surgery_forms')
            .select('*')
            .eq('surgery_id', surgeryId)
            .maybeSingle();

        // 3. Fetch active users/doctors to resolve license numbers for ayudante_1 / ayudante_2 if needed
        const { data: usersList } = await supabase
            .from('users')
            .select('name, license_number, doctor_id, doctors(name, full_name, license_number, specialty, globalapp_patologia)')
            .eq('active', true);

        const findLicenseByName = (name?: string | null): string => {
            if (!name || !usersList) return '';
            const norm = name.trim().toLowerCase();
            const match = usersList.find((u: any) =>
                (u.name && u.name.trim().toLowerCase() === norm) ||
                (u.doctors?.name && u.doctors.name.trim().toLowerCase() === norm) ||
                (u.doctors?.full_name && u.doctors.full_name.trim().toLowerCase() === norm)
            );
            return match?.license_number || (match?.doctors as any)?.license_number || '';
        };

        const patientDni = (sx.patient?.document_number || sx.patient_dni || '').toString().replace(/\D/g, '');
        const patientName = sx.patient?.full_name || sx.patient?.name || sx.patient_name || '';
        const surgeryDate = (sx.surgery_date || new Date().toISOString().split('T')[0]).substring(0, 10);

        const rawStartTime = (overrides?.startTime || form?.cirugia_inicio || sx.actual_start_time || sx.start_time || sx.planned_start_time || '08:00').substring(0, 5);
        const estimatedDuration = Number(sx.estimated_duration || 60);
        const estimatedEndTime = addMinutesToHHmm(rawStartTime, estimatedDuration);
        const rawEndTime = (overrides?.endTime || form?.cirugia_fin || sx.actual_end_time || estimatedEndTime).substring(0, 5);

        const isAmbulatory = Boolean(
            sx.is_ambulatory === true ||
            sx.operating_room?.is_ambulatory === true
        );

        const doctorName = sx.doctor?.full_name || sx.doctor?.name || sx.doctor_name || '';
        const doctorLicense = sx.doctor?.license_number || findLicenseByName(doctorName);
        const specialty = sx.doctor?.globalapp_patologia || sx.doctor?.specialty || 'TRAUMATOLOGIA';

        const isLocalAnesthesia = Boolean(
            sx.anesthesia_type && String(sx.anesthesia_type).trim().toLowerCase().includes('local')
        );
        let anesthetistName = isLocalAnesthesia
            ? ''
            : (sx.anesthesiologist?.full_name || sx.anesthesiologist?.name || sx.anesthesiologist_name || '');
        let anesthetistLicense = isLocalAnesthesia ? '' : (sx.anesthesiologist?.license_number || '');
        if (!isLocalAnesthesia && !anesthetistName && sx.anesthesiologist_id && usersList) {
            const uAnes = usersList.find((u: any) => u.doctor_id === sx.anesthesiologist_id);
            if (uAnes) {
                anesthetistName = uAnes.name;
                anesthetistLicense = uAnes.license_number || (uAnes.doctors as any)?.license_number || '';
            }
        }

        const ayudante1Name = form?.ayudante_1 || '';
        const ayudante1License = findLicenseByName(ayudante1Name);
        const ayudante2Name = form?.ayudante_2 || '';
        const ayudante2License = findLicenseByName(ayudante2Name);

        return {
            surgeryId,
            action,
            patientDni,
            patientName,
            surgeryDate,
            startTime: rawStartTime,
            endTime: rawEndTime,
            orName: sx.operating_room?.name || 'Quirófano 1',
            specialty,
            isAmbulatory,
            anesthesiaType: sx.anesthesia_type || 'General',
            doctorName,
            doctorLicense,
            anesthetistName,
            anesthetistLicense,
            ayudante1Name,
            ayudante1License,
            ayudante2Name,
            ayudante2License,
            anatomiaPatologica: form?.anatomia_patologica || '',
            arcoEnC: Boolean(form?.arco_en_c),
            arcoEnCSynced: Boolean(form?.arco_en_c_synced),
            showBrowser,
            ...overrides
        };
    } catch (err) {
        console.error('[GlobalappSync] Error armando payload:', err);
        return null;
    }
}

export interface GlobalappAuditParams {
    surgeryId: string;
    userName: string;
    auditAction: 'SYNC_GLOBALAPP' | 'SYNC_GLOBALAPP_ERROR' | 'SYNC_GLOBALAPP_DELEGATED' | 'SYNC_GLOBALAPP_QUEUED';
    syncAction: string;
    payload?: Partial<GlobalappSyncPayload> | any;
    result?: any;
    description: string;
}

/** Persists GlobalApp / Arco en C connection trace and result into quirofano.audit_logs.meta. */
export async function logGlobalappAudit({
    surgeryId,
    userName,
    auditAction,
    syncAction,
    payload,
    result,
    description
}: GlobalappAuditParams): Promise<void> {
    try {
        const { error } = await supabase.from('audit_logs').insert({
            user_name: userName,
            user_role: 'Quirofano',
            action: auditAction,
            resource: 'Cirugía',
            resource_id: surgeryId,
            description,
            meta: {
                source: 'globalappSync',
                sync_action: syncAction,
                success: result?.success ?? null,
                mode: result?.mode ?? null,
                duration_ms: result?.duration_ms ?? null,
                error: result?.error ?? null,
                already_existed: result?.alreadyExisted ?? null,
                created: result?.created ?? null,
                deleted: result?.deleted ?? null,
                run_log: result?.run_log ?? null,
                log_lines: Array.isArray(result?.log_lines) ? result.log_lines : undefined,
                diagnostics: result?.diagnostics ?? undefined,
                patient_name: payload?.patientName ?? null,
                patient_dni: payload?.patientDni ?? null,
                surgery_date: payload?.surgeryDate ?? null,
                arco_en_c: payload?.arcoEnC ?? null,
                trigger_pac: payload?.triggerPac ?? null,
                result
            }
        });
        if (error) {
            console.warn('[GlobalappSync] Error guardando audit_log:', error.message);
        }
    } catch (err: any) {
        console.warn('[GlobalappSync] Excepción guardando audit_log:', err?.message || err);
    }
}

/** Persists a sync job into globalapp_sync_queue (v2 isolated from legacy v3.13.71 PCs) and notifies active bridges via broadcast. */
async function enqueueAndNotifyBridge({
    surgeryId,
    action,
    payload,
    requestId,
    delegatedMode,
    delegatedDescription,
    queuedDescription
}: {
    surgeryId: string;
    action: GlobalappSyncPayload['action'];
    payload: GlobalappSyncPayload;
    requestId: string;
    delegatedMode: string;
    delegatedDescription: string;
    queuedDescription: string;
}): Promise<{ success: boolean; delegated?: boolean; queued?: boolean; mode?: string; error?: string }> {
    let queueId: string | null = null;
    try {
        const { data: qRow, error: qErr } = await supabase
            .from('globalapp_sync_queue')
            .insert({
                surgery_id: surgeryId,
                action,
                payload,
                status: GLOBALAPP_QUEUE_PENDING_STATUS
            })
            .select('id')
            .maybeSingle();
        if (!qErr && qRow?.id) {
            queueId = qRow.id;
        }
    } catch (qEx) {
        console.warn('[GlobalappSync] No se pudo insertar en globalapp_sync_queue:', qEx);
    }

    let bridgeOnline = false;
    try {
        const { data: bridgeRow } = await supabase
            .from('globalapp_bridge_status')
            .select('last_seen, host_info')
            .eq('id', GLOBALAPP_BRIDGE_STATUS_ID)
            .maybeSingle();
        const parsedInfo = parseBridgeStatusInfo(bridgeRow?.host_info);
        bridgeOnline = Boolean(
            !parsedInfo.disconnected &&
            bridgeRow?.last_seen &&
            (Date.now() - new Date(bridgeRow.last_seen).getTime()) < 3 * 60 * 1000
        );
    } catch {
        // Fallback: still attempt broadcast if queue insert failed
    }

    if (bridgeOnline || !queueId) {
        try {
            const channel = supabase.channel('globalapp-sync-bridge');
            await channel.send({
                type: 'broadcast',
                event: GLOBALAPP_BRIDGE_SYNC_EVENT,
                payload: {
                    requestId,
                    queueId,
                    syncPayload: payload
                }
            });
            await logGlobalappAudit({
                surgeryId,
                userName: 'Sistema Globalapp (Web/Tablet)',
                auditAction: 'SYNC_GLOBALAPP_DELEGATED',
                syncAction: action,
                payload,
                result: { success: true, delegated: true, mode: delegatedMode, queueId },
                description: delegatedDescription
            });
            return { success: true, delegated: true, mode: delegatedMode };
        } catch (bErr: any) {
            if (!queueId) {
                return { success: false, error: `Error delegando a PC de Quirófano: ${bErr?.message || bErr}` };
            }
        }
    }

    await logGlobalappAudit({
        surgeryId,
        userName: 'Sistema Globalapp (Web/Tablet)',
        auditAction: 'SYNC_GLOBALAPP_QUEUED',
        syncAction: action,
        payload,
        result: { success: true, queued: true, mode: 'queued_for_bridge', queueId },
        description: queuedDescription
    });

    return { success: true, queued: true, mode: 'queued_for_bridge' };
}

const GLOBALAPP_CLOUD_DIRECT = false;

export async function triggerGlobalappSync(
    surgeryId: string,
    action: 'start' | 'finish' | 'sync' | 'arco_en_c_only' | 'arco_en_c_revert',
    showBrowser: boolean = false,
    overrides?: Partial<GlobalappSyncPayload>
): Promise<{ success: boolean; delegated?: boolean; queued?: boolean; mode?: string; parteId?: number; error?: string }> {
    const payload = await buildGlobalappPayload(surgeryId, action, showBrowser, overrides);
    if (!payload) {
        return { success: false, error: 'No se pudo construir el paquete de datos de la cirugía.' };
    }

    const electronAPI = (window as any).electronAPI;
    const canRunLocalScraper = Boolean(
        electronAPI &&
        typeof electronAPI.runGlobalappScraper === 'function' &&
        (showBrowser || isLocalGlobalappBridgeEnabled())
    );

    // A. Acción exclusiva Arco en C (disparada tras 5 segundos de marcar el checkbox en vivo)
    if (action === 'arco_en_c_only') {
        const syncPayload = { ...payload, triggerPac: true };
        if (canRunLocalScraper) {
            try {
                console.log('[GlobalappSync] Ejecutando scraper de Arco en C localmente en Electron (con PAC)...', syncPayload);
                const res = await runLocalGlobalappScraper(electronAPI, syncPayload);
                if (res?.success) {
                    await supabase
                        .from('surgery_forms')
                        .upsert({
                            surgery_id: surgeryId,
                            arco_en_c: true,
                            arco_en_c_synced: true,
                            updated_at: new Date().toISOString()
                        }, { onConflict: 'surgery_id' });
                } else {
                    await supabase
                        .from('surgery_forms')
                        .upsert({
                            surgery_id: surgeryId,
                            arco_en_c: false,
                            arco_en_c_synced: false,
                            updated_at: new Date().toISOString()
                        }, { onConflict: 'surgery_id' });
                }
                await logGlobalappAudit({
                    surgeryId,
                    userName: 'Sistema Globalapp (Electron)',
                    auditAction: res?.success ? 'SYNC_GLOBALAPP' : 'SYNC_GLOBALAPP_ERROR',
                    syncAction: 'arco_en_c_only',
                    payload: syncPayload,
                    result: res,
                    description: res?.success
                        ? `Arco en C sincronizado (${res.mode || 'ok'}) para ${payload.patientName} (DNI ${payload.patientDni}).`
                        : `Error sincronizando Arco en C para ${payload.patientName} (DNI ${payload.patientDni}): ${res?.error || 'Desconocido'}`
                });
                return res;
            } catch (err: any) {
                await supabase
                    .from('surgery_forms')
                    .upsert({
                        surgery_id: surgeryId,
                        arco_en_c: false,
                        arco_en_c_synced: false,
                        updated_at: new Date().toISOString()
                    }, { onConflict: 'surgery_id' });
                await logGlobalappAudit({
                    surgeryId,
                    userName: 'Sistema Globalapp (Electron)',
                    auditAction: 'SYNC_GLOBALAPP_ERROR',
                    syncAction: 'arco_en_c_only',
                    payload: syncPayload,
                    result: { success: false, error: err.message },
                    description: `Excepción sincronizando Arco en C para ${payload.patientName} (DNI ${payload.patientDni}): ${err.message}`
                });
                return { success: false, error: err.message };
            }
        }

        console.log('[GlobalappSync] Delegando Arco en C a PC Quirófano vía cola/broadcast (con PAC)...', syncPayload);
        return enqueueAndNotifyBridge({
            surgeryId,
            action: 'arco_en_c_only',
            payload: syncPayload,
            requestId: `arco-en-c-${surgeryId}-${Date.now()}`,
            delegatedMode: 'delegated_to_pc',
            delegatedDescription: `Arco en C delegado a PC Quirófano para ${payload.patientName} (DNI ${payload.patientDni}).`,
            queuedDescription: `Arco en C encolado para ${payload.patientName} (DNI ${payload.patientDni}): esperando puente Electron.`
        });
    }

    // A2. Reversión / Eliminación de Arco en C (disparada tras destildar el checkbox)
    if (action === 'arco_en_c_revert') {
        const syncPayload = { ...payload, action: 'arco_en_c_revert' as const };
        if (canRunLocalScraper) {
            try {
                console.log('[GlobalappSync] Ejecutando eliminación de Arco en C localmente en Electron...', syncPayload);
                const res = await runLocalGlobalappScraper(electronAPI, syncPayload);
                if (res?.success) {
                    await supabase
                        .from('surgery_forms')
                        .upsert({
                            surgery_id: surgeryId,
                            arco_en_c: false,
                            arco_en_c_synced: false,
                            updated_at: new Date().toISOString()
                        }, { onConflict: 'surgery_id' });
                }
                await logGlobalappAudit({
                    surgeryId,
                    userName: 'Sistema Globalapp (Electron)',
                    auditAction: res?.success ? 'SYNC_GLOBALAPP' : 'SYNC_GLOBALAPP_ERROR',
                    syncAction: 'arco_en_c_revert',
                    payload: syncPayload,
                    result: res,
                    description: res?.success
                        ? `Reversión de Arco en C completada (${res.mode || 'ok'}) para ${payload.patientName} (DNI ${payload.patientDni}).`
                        : `Error revirtiendo Arco en C para ${payload.patientName} (DNI ${payload.patientDni}): ${res?.error || 'Desconocido'}`
                });
                return res;
            } catch (err: any) {
                await logGlobalappAudit({
                    surgeryId,
                    userName: 'Sistema Globalapp (Electron)',
                    auditAction: 'SYNC_GLOBALAPP_ERROR',
                    syncAction: 'arco_en_c_revert',
                    payload: syncPayload,
                    result: { success: false, error: err.message },
                    description: `Excepción revirtiendo Arco en C para ${payload.patientName} (DNI ${payload.patientDni}): ${err.message}`
                });
                return { success: false, error: err.message };
            }
        }

        console.log('[GlobalappSync] Delegando eliminación de Arco en C a PC Quirófano...', syncPayload);
        return enqueueAndNotifyBridge({
            surgeryId,
            action: 'arco_en_c_revert',
            payload: syncPayload,
            requestId: `arco-en-c-revert-${surgeryId}-${Date.now()}`,
            delegatedMode: 'delegated_to_pc',
            delegatedDescription: `Reversión de Arco en C delegada a PC Quirófano para ${payload.patientName} (DNI ${payload.patientDni}).`,
            queuedDescription: `Reversión de Arco en C encolada para ${payload.patientName} (DNI ${payload.patientDni}): esperando puente Electron.`
        });
    }

    // B. Sincronización completa (start, finish, sync al guardar ficha)
    // 1. Cloud directo DESACTIVADO por defecto (2026-12-04): las IPs de Supabase (sa-east-1) reciben 429 de
    //    Cloudflare. Todo el tráfico a GlobalApp sale desde la PC Quirófano (IP fija de la clínica).
    //    Para reactivar el camino Cloud, poner GLOBALAPP_CLOUD_DIRECT = true.
    if (GLOBALAPP_CLOUD_DIRECT) try {
        console.log('[GlobalappSync] Sincronizando directo en la nube vía Edge Function globalapp-sync...', payload);
        const { data: cloudRes, error: fnError } = await supabase.functions.invoke('globalapp-sync', {
            body: payload
        });

        if (!fnError && cloudRes && cloudRes.success) {
            await logGlobalappAudit({
                surgeryId,
                userName: 'Sistema Globalapp (Cloud)',
                auditAction: 'SYNC_GLOBALAPP',
                syncAction: action,
                payload,
                result: cloudRes,
                description: `Sincronización Globalapp (${action.toUpperCase()} - ${cloudRes.mode || 'ok'}) completada para ${payload.patientName} (DNI ${payload.patientDni}).`
            });

            // Al guardar la ficha técnica:
            // REGLA ESTRICTA: Se chequea si la prestación 340907 está cargada (y se agrega si falta),
            // pero NUNCA se pulsa el botón PAC (triggerPac: false), ya que PAC es exclusivamente para enviar el worklist al tildar en vivo.
            if (payload.arcoEnC) {
                const arcoPayload = { ...payload, action: 'arco_en_c_only' as const, triggerPac: false };
                if (canRunLocalScraper) {
                    runLocalGlobalappScraper(electronAPI, arcoPayload).then(async (arcoRes: any) => {
                        if (arcoRes?.success) {
                            await supabase
                                .from('surgery_forms')
                                .upsert({
                                    surgery_id: surgeryId,
                                    arco_en_c: true,
                                    arco_en_c_synced: true,
                                    updated_at: new Date().toISOString()
                                }, { onConflict: 'surgery_id' });
                        }
                        await logGlobalappAudit({
                            surgeryId,
                            userName: 'Sistema Globalapp (Electron)',
                            auditAction: arcoRes?.success ? 'SYNC_GLOBALAPP' : 'SYNC_GLOBALAPP_ERROR',
                            syncAction: 'arco_en_c_only',
                            payload: arcoPayload,
                            result: arcoRes,
                            description: arcoRes?.success
                                ? `Verificación Arco en C post-sync (${arcoRes.mode || 'ok'}) para ${payload.patientName} (DNI ${payload.patientDni}).`
                                : `Error verificando Arco en C post-sync para ${payload.patientName} (DNI ${payload.patientDni}): ${arcoRes?.error || 'Desconocido'}`
                        });
                    }).catch(console.error);
                } else {
                    enqueueAndNotifyBridge({
                        surgeryId,
                        action: 'arco_en_c_only',
                        payload: arcoPayload,
                        requestId: `arco-en-c-check-${surgeryId}-${Date.now()}`,
                        delegatedMode: 'delegated_to_pc',
                        delegatedDescription: `Verificación Arco en C post-sync delegada a PC Quirófano para ${payload.patientName} (DNI ${payload.patientDni}).`,
                        queuedDescription: `Verificación Arco en C post-sync encolada para ${payload.patientName} (DNI ${payload.patientDni}).`
                    }).catch(console.error);
                }
            } else if (!payload.arcoEnC && payload.arcoEnCSynced) {
                // Si fue destildado y estaba sincronizado previamente, revertir/eliminar en GlobalApp
                const revertPayload = { ...payload, action: 'arco_en_c_revert' as const };
                if (canRunLocalScraper) {
                    runLocalGlobalappScraper(electronAPI, revertPayload).then(async (arcoRes: any) => {
                        if (arcoRes?.success) {
                            await supabase
                                .from('surgery_forms')
                                .upsert({
                                    surgery_id: surgeryId,
                                    arco_en_c: false,
                                    arco_en_c_synced: false,
                                    updated_at: new Date().toISOString()
                                }, { onConflict: 'surgery_id' });
                        }
                        await logGlobalappAudit({
                            surgeryId,
                            userName: 'Sistema Globalapp (Electron)',
                            auditAction: arcoRes?.success ? 'SYNC_GLOBALAPP' : 'SYNC_GLOBALAPP_ERROR',
                            syncAction: 'arco_en_c_revert',
                            payload: revertPayload,
                            result: arcoRes,
                            description: arcoRes?.success
                                ? `Reversión Arco en C post-sync (${arcoRes.mode || 'ok'}) para ${payload.patientName} (DNI ${payload.patientDni}).`
                                : `Error revirtiendo Arco en C post-sync para ${payload.patientName} (DNI ${payload.patientDni}): ${arcoRes?.error || 'Desconocido'}`
                        });
                    }).catch(console.error);
                } else {
                    enqueueAndNotifyBridge({
                        surgeryId,
                        action: 'arco_en_c_revert',
                        payload: revertPayload,
                        requestId: `arco-en-c-revert-${surgeryId}-${Date.now()}`,
                        delegatedMode: 'delegated_to_pc',
                        delegatedDescription: `Reversión Arco en C post-sync delegada a PC Quirófano para ${payload.patientName} (DNI ${payload.patientDni}).`,
                        queuedDescription: `Reversión Arco en C post-sync encolada para ${payload.patientName} (DNI ${payload.patientDni}).`
                    }).catch(console.error);
                }
            }

            return cloudRes;
        }

        if (cloudRes && !cloudRes.success) {
            const errStr = String(cloudRes.error || '');
            const isRateOrAuthLimit = /429|too many requests|globalapp no disponible|error login globalapp|no se recibió cookie token|captcha|turnstile|verific|401|403|fetch failed|timeout|502|503|504/i.test(errStr);
            if (!isRateOrAuthLimit) {
                console.warn('[GlobalappSync] Respuesta con alerta de globalapp-sync:', cloudRes.error);
                await logGlobalappAudit({
                    surgeryId,
                    userName: 'Sistema Globalapp (Cloud)',
                    auditAction: 'SYNC_GLOBALAPP_ERROR',
                    syncAction: action,
                    payload,
                    result: cloudRes,
                    description: `Error en sincronización Globalapp (${action.toUpperCase()}): ${cloudRes.error}`
                });
                return { success: false, error: cloudRes.error };
            }
            console.warn('[GlobalappSync] Edge Function bloqueada/rate-limited (429/red), derivando a PC Quirófano:', errStr.slice(0, 120));
        }

        if (fnError) {
            console.warn('[GlobalappSync] Error invocando Edge Function, intentando fallback...', fnError);
        }
    } catch (cloudErr: any) {
        console.warn('[GlobalappSync] Excepción en Edge Function, intentando fallback...', cloudErr);
    }

    // 2. Fallback: If running inside an enabled Electron bridge (or explicit showBrowser), execute Playwright scraper locally
    if (canRunLocalScraper) {
        try {
            console.log('[GlobalappSync] Ejecutando scraper localmente en Electron (fallback)...', payload);
            const res = await runLocalGlobalappScraper(electronAPI, payload);
            if (res?.success) {
                if (payload.arcoEnC) {
                    await supabase
                        .from('surgery_forms')
                        .update({ arco_en_c_synced: true, updated_at: new Date().toISOString() })
                        .eq('surgery_id', surgeryId);
                } else if (!payload.arcoEnC && payload.arcoEnCSynced) {
                    await supabase
                        .from('surgery_forms')
                        .update({ arco_en_c: false, arco_en_c_synced: false, updated_at: new Date().toISOString() })
                        .eq('surgery_id', surgeryId);
                }
            }
            await logGlobalappAudit({
                surgeryId,
                userName: 'Sistema Globalapp (Electron)',
                auditAction: res?.success ? 'SYNC_GLOBALAPP' : 'SYNC_GLOBALAPP_ERROR',
                syncAction: action,
                payload,
                result: res,
                description: res?.success
                    ? `Sincronización Globalapp (${action.toUpperCase()} - ${res.mode || 'ok'}) completada para ${payload.patientName} (DNI ${payload.patientDni}).`
                    : `Error en sincronización Globalapp (${action.toUpperCase()}): ${res?.error || 'Desconocido'}`
            });
            return res;
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    // 3. Web/Tablet fallback: enqueue atomically in globalapp_sync_queue and notify PC Quirófano via Broadcast
    return enqueueAndNotifyBridge({
        surgeryId,
        action,
        payload,
        requestId: `sync-${action}-${surgeryId}-${Date.now()}`,
        delegatedMode: 'delegated_to_pc_fallback',
        delegatedDescription: `Sincronización Globalapp (${action.toUpperCase()}) delegada a PC Quirófano para ${payload.patientName} (DNI ${payload.patientDni}).`,
        queuedDescription: `Sincronización Globalapp (${action.toUpperCase()}) encolada para ${payload.patientName} (DNI ${payload.patientDni}): Cloud no disponible, esperando puente Electron.`
    });
}

export interface GlobalappStartReadiness {
    ready: boolean;
    reason?: 'bridge_offline' | 'auth_required' | 'session_expired';
    bridgeHost: string;
    message: string;
}

function decodeJwtExpMs(cookieStr: string): number | null {
    const match = cookieStr.match(/token=([^;\s]+)/);
    const jwt = match?.[1];
    if (!jwt) return null;
    const parts = jwt.split('.');
    if (parts.length < 2) return null;
    try {
        const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
        const payload = JSON.parse(atob(padded));
        return typeof payload?.exp === 'number' ? payload.exp * 1000 : null;
    } catch {
        return null;
    }
}

/**
 * Verifies that the GlobalApp bridge is online and has an active, non-expired session
 * before allowing a surgery to be started.
 */
export async function checkGlobalappReadyForStart(): Promise<GlobalappStartReadiness> {
    const fallbackHost = 'la computadora habilitada';
    try {
        const { data: rows, error } = await supabase
            .from('globalapp_bridge_status')
            .select('id, last_seen, host_info')
            .in('id', [GLOBALAPP_BRIDGE_STATUS_ID, 'auth_state', 'cloud_session', 'bridge_owner']);

        if (error) {
            return {
                ready: false,
                reason: 'bridge_offline',
                bridgeHost: fallbackHost,
                message: `No se puede iniciar la cirugía: no se pudo verificar el estado de GlobalApp (${error.message}).\n\nDebe iniciar sesión en GlobalApp desde la computadora habilitada para tal fin (${fallbackHost}) y luego volver a intentar.`
            };
        }

        const bridgeRow = rows?.find((r: any) => r.id === GLOBALAPP_BRIDGE_STATUS_ID);
        const authRow = rows?.find((r: any) => r.id === 'auth_state');
        const cloudRow = rows?.find((r: any) => r.id === 'cloud_session');
        const ownerRow = rows?.find((r: any) => r.id === 'bridge_owner');

        const parsedBridge = parseBridgeStatusInfo(bridgeRow?.host_info);
        let ownerHost = '';
        if (ownerRow?.host_info) {
            try {
                ownerHost = JSON.parse(ownerRow.host_info)?.hostname || '';
            } catch {
                ownerHost = '';
            }
        }
        const bridgeHost = parsedBridge.hostname || ownerHost || fallbackHost;

        const bridgeOnline = Boolean(
            bridgeRow?.last_seen &&
            !parsedBridge.disconnected &&
            Date.now() - new Date(bridgeRow.last_seen).getTime() < 2 * 60 * 1000
        );

        if (!bridgeOnline) {
            return {
                ready: false,
                reason: 'bridge_offline',
                bridgeHost,
                message: `No se puede iniciar la cirugía: GlobalApp debe estar online y con sesión activa (el puente está desconectado).\n\nDebe iniciar sesión en GlobalApp desde la computadora habilitada para tal fin (${bridgeHost}) y luego volver a intentar.`
            };
        }

        if (authRow?.host_info) {
            try {
                const parsedAuth = JSON.parse(authRow.host_info);
                if (parsedAuth?.status === 'auth_required') {
                    return {
                        ready: false,
                        reason: 'auth_required',
                        bridgeHost,
                        message: `No se puede iniciar la cirugía: GlobalApp requiere iniciar sesión.\n\nDebe iniciar sesión en GlobalApp desde la computadora habilitada para tal fin (${bridgeHost}) y luego volver a intentar.`
                    };
                }
            } catch {
                // ignore malformed auth_state
            }
        }

        let sessionValid = false;
        if (cloudRow?.host_info) {
            try {
                const parsedCloud = JSON.parse(cloudRow.host_info);
                const cookieStr = typeof parsedCloud?.cookie === 'string' ? parsedCloud.cookie : '';
                const expMs = cookieStr ? decodeJwtExpMs(cookieStr) : null;
                if (expMs !== null) {
                    sessionValid = expMs > Date.now() + 60_000;
                } else if (cloudRow.last_seen) {
                    sessionValid = Date.now() - new Date(cloudRow.last_seen).getTime() < 55 * 60 * 1000;
                }
            } catch {
                sessionValid = false;
            }
        }

        if (!sessionValid) {
            return {
                ready: false,
                reason: 'session_expired',
                bridgeHost,
                message: `No se puede iniciar la cirugía: la sesión de GlobalApp está vencida o no iniciada.\n\nDebe iniciar sesión en GlobalApp desde la computadora habilitada para tal fin (${bridgeHost}) y luego volver a intentar.`
            };
        }

        return { ready: true, bridgeHost, message: '' };
    } catch {
        return {
            ready: false,
            reason: 'bridge_offline',
            bridgeHost: fallbackHost,
            message: `No se puede iniciar la cirugía: GlobalApp debe estar online y con sesión activa.\n\nDebe iniciar sesión en GlobalApp desde la computadora habilitada para tal fin (${fallbackHost}) y luego volver a intentar.`
        };
    }
}
