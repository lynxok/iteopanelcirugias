import React, { useCallback, useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { supabase } from '../../src/lib/supabase';
import {
    claimBridgeOwnership,
    disconnectAllRemoteBridges,
    fetchGlobalappSessionStats,
    GLOBALAPP_AUTH_STATE_EVENT,
    GLOBALAPP_BRIDGE_CONFIG_EVENT,
    GLOBALAPP_BRIDGE_STATUS_ID,
    GLOBALAPP_QUEUE_PENDING_STATUS,
    GlobalappAuthStatus,
    GlobalappSessionStats,
    isLocalGlobalappBridgeEnabled,
    parseBridgeStatusInfo,
    setLocalGlobalappBridgeEnabled,
    syncLocalGlobalappBridgeFromAppConfig,
    triggerGlobalappInteractiveLogin
} from '../../src/lib/globalappSync';

interface BridgeStatusInfo {
    last_seen?: string | null;
    host_info?: string | null;
}

function formatDurationSeconds(sec?: number | null): string {
    if (sec === null || sec === undefined || isNaN(sec)) return '—';
    if (sec < 60) return `${sec}s`;
    const mins = Math.floor(sec / 60);
    if (mins < 60) return `${mins}m`;
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

const EVENT_LABELS: Record<string, { label: string; cls: string }> = {
    login_success: { label: 'Login OK', cls: 'bg-indigo-100 text-indigo-800' },
    session_reused: { label: 'Reutilizada', cls: 'bg-emerald-100 text-emerald-800' },
    session_expired: { label: 'Venció', cls: 'bg-amber-100 text-amber-800' },
    challenge_shown: { label: 'Pidió Checkbox', cls: 'bg-rose-100 text-rose-800' },
    login_failed: { label: 'Error Login', cls: 'bg-slate-200 text-slate-700' }
};

/**
 * Local per-PC configuration tab for enabling/disabling the Electron GlobalApp background bridge
 * and opening the interactive login window when GlobalApp asks for human verification.
 */
export const GlobalappBridgeTab: React.FC = () => {
    const isElectron = !!(window as any).electronAPI?.runGlobalappScraper;
    const [enabled, setEnabled] = useState<boolean>(() => isLocalGlobalappBridgeEnabled());
    const [saving, setSaving] = useState<boolean>(false);
    const [loggingIn, setLoggingIn] = useState<boolean>(false);
    const [bridgeStatus, setBridgeStatus] = useState<BridgeStatusInfo | null>(null);
    const [authState, setAuthState] = useState<GlobalappAuthStatus>('ok');
    const [authMessage, setAuthMessage] = useState<string | null>(null);
    const [cloudSessionAt, setCloudSessionAt] = useState<string | null>(null);
    const [pendingCount, setPendingCount] = useState<number>(0);
    const [loadingStatus, setLoadingStatus] = useState<boolean>(false);
    const [disconnectingRemote, setDisconnectingRemote] = useState<boolean>(false);
    const [statsDays, setStatsDays] = useState<number>(14);
    const [sessionStats, setSessionStats] = useState<GlobalappSessionStats | null>(null);
    const [feedback, setFeedback] = useState<{ text: string; type: 'success' | 'info' | 'error' } | null>(null);

    const refreshBridgeStatus = useCallback(async (daysOverride?: number) => {
        setLoadingStatus(true);
        try {
            const [{ data: statusRows }, { count }, stats] = await Promise.all([
                supabase
                    .from('globalapp_bridge_status')
                    .select('id, last_seen, host_info')
                    .in('id', [GLOBALAPP_BRIDGE_STATUS_ID, 'auth_state', 'cloud_session']),
                supabase
                    .from('globalapp_sync_queue')
                    .select('id', { count: 'exact', head: true })
                    .in('status', [GLOBALAPP_QUEUE_PENDING_STATUS, 'pending']),
                fetchGlobalappSessionStats(daysOverride ?? statsDays)
            ]);
            const bridge = statusRows?.find((r: any) => r.id === GLOBALAPP_BRIDGE_STATUS_ID) || null;
            const authRow = statusRows?.find((r: any) => r.id === 'auth_state');
            const cloudRow = statusRows?.find((r: any) => r.id === 'cloud_session');

            setBridgeStatus(bridge);
            setCloudSessionAt(cloudRow?.last_seen || null);
            setSessionStats(stats);
            if (authRow?.host_info) {
                try {
                    const parsed = JSON.parse(authRow.host_info);
                    setAuthState(parsed?.status === 'auth_required' ? 'auth_required' : 'ok');
                    setAuthMessage(parsed?.message || null);
                } catch {
                    setAuthState('ok');
                    setAuthMessage(null);
                }
            } else {
                setAuthState('ok');
                setAuthMessage(null);
            }
            setPendingCount(count || 0);
        } catch (err) {
            console.warn('[GlobalappBridgeTab] Error consultando estado del puente:', err);
        } finally {
            setLoadingStatus(false);
        }
    }, [statsDays]);

    useEffect(() => {
        if (isElectron) {
            syncLocalGlobalappBridgeFromAppConfig().then((val) => setEnabled(val));
        }
        refreshBridgeStatus();

        const handleAuthEvent = () => {
            refreshBridgeStatus();
        };
        const handleConfigEvent = () => {
            if (isElectron) setEnabled(isLocalGlobalappBridgeEnabled());
            refreshBridgeStatus();
        };
        window.addEventListener(GLOBALAPP_AUTH_STATE_EVENT, handleAuthEvent);
        window.addEventListener(GLOBALAPP_BRIDGE_CONFIG_EVENT, handleConfigEvent);
        return () => {
            window.removeEventListener(GLOBALAPP_AUTH_STATE_EVENT, handleAuthEvent);
            window.removeEventListener(GLOBALAPP_BRIDGE_CONFIG_EVENT, handleConfigEvent);
        };
    }, [isElectron, refreshBridgeStatus]);

    const handleToggle = async () => {
        if (!isElectron || saving) return;
        const nextVal = !enabled;
        setSaving(true);
        setEnabled(nextVal);
        try {
            if (nextVal) {
                await claimBridgeOwnership();
            }
            await setLocalGlobalappBridgeEnabled(nextVal);
            if (!nextVal) {
                await disconnectAllRemoteBridges();
            }
            setFeedback({
                text: nextVal
                    ? 'Puente GlobalApp ACTIVADO exclusivamente en esta PC. Cualquier otra PC puente v3.13.73+ queda apagada.'
                    : 'Puente GlobalApp DESACTIVADO en esta PC.',
                type: nextVal ? 'success' : 'info'
            });
            setTimeout(() => {
                refreshBridgeStatus();
            }, 1200);
            setTimeout(() => setFeedback(null), 4500);
        } finally {
            setSaving(false);
        }
    };

    const handleDisconnectAll = async () => {
        if (disconnectingRemote) return;
        if (!window.confirm('¿Desconectar todas las PCs puente GlobalApp activas en la red? Luego podés volver a activar el switch solo en la PC de Quirófano.')) {
            return;
        }
        setDisconnectingRemote(true);
        try {
            await disconnectAllRemoteBridges();
            if (isElectron) {
                await setLocalGlobalappBridgeEnabled(false);
                setEnabled(false);
            }
            setFeedback({
                text: 'Se envió la orden de desconexión a todas las PCs puente. Activá el switch solo en la PC de Quirófano.',
                type: 'info'
            });
            setTimeout(() => refreshBridgeStatus(), 800);
            setTimeout(() => setFeedback(null), 5000);
        } finally {
            setDisconnectingRemote(false);
        }
    };

    const handleInteractiveLogin = async () => {
        if (!isElectron || loggingIn) return;
        setLoggingIn(true);
        setFeedback({
            text: 'Abriendo ventana visible de GlobalApp. Completá el inicio de sesión (y la verificación si aparece)...',
            type: 'info'
        });
        try {
            const res = await triggerGlobalappInteractiveLogin();
            if (res?.success) {
                setFeedback({
                    text: 'Sesión de GlobalApp verificada y compartida con la nube y Trípticos.',
                    type: 'success'
                });
                await refreshBridgeStatus();
            } else {
                setFeedback({
                    text: res?.error || 'No se completó el inicio de sesión en GlobalApp.',
                    type: 'error'
                });
            }
        } finally {
            setLoggingIn(false);
            setTimeout(() => setFeedback(null), 6000);
        }
    };

    const parsedBridgeInfo = parseBridgeStatusInfo(bridgeStatus?.host_info);
    const isRemoteOnline = Boolean(
        !parsedBridgeInfo.disconnected &&
        bridgeStatus?.last_seen &&
        Date.now() - new Date(bridgeStatus.last_seen).getTime() < 2 * 60 * 1000
    );

    const hasFreshCloudSession = Boolean(
        cloudSessionAt && Date.now() - new Date(cloudSessionAt).getTime() < 24 * 60 * 60 * 1000
    );

    const remainingExpSec = sessionStats?.currentTokenExp
        ? Math.round((new Date(sessionStats.currentTokenExp).getTime() - Date.now()) / 1000)
        : null;

    return (
        <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            className="p-4 md:p-8 space-y-6"
        >
            <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden">
                <div className="p-6 border-b border-slate-100 bg-slate-50/50">
                    <h3 className="text-lg font-bold text-slate-900 flex items-center gap-2">
                        <span className="material-symbols-outlined text-blue-600">hub</span>
                        Puente GlobalApp {isElectron ? '(Esta Computadora)' : '(Vista Web)'}
                    </h3>
                    <p className="text-sm text-slate-500 mt-1">
                        {isElectron
                            ? 'Configuración exclusiva de este equipo. Por defecto viene apagado para evitar que otras PCs abran Chrome en segundo plano.'
                            : 'Desde la web podés monitorear el estado del puente de Quirófano y las estadísticas de duración de sesión.'}
                    </p>
                </div>

                <div className="p-6 space-y-6">
                    {feedback && (
                        <div className={`p-4 rounded-xl text-sm font-bold border ${
                            feedback.type === 'success'
                                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                : feedback.type === 'error'
                                ? 'bg-rose-50 text-rose-800 border-rose-200'
                                : 'bg-blue-50 text-blue-800 border-blue-200'
                        }`}>
                            {feedback.text}
                        </div>
                    )}

                    {isElectron ? (
                        <>
                            <div className={`flex items-center justify-between gap-4 p-5 rounded-2xl border transition-all ${
                                enabled
                                    ? 'bg-emerald-50/70 border-emerald-200'
                                    : 'bg-slate-50 border-slate-200'
                            }`}>
                                <div className="space-y-1">
                                    <div className="flex items-center gap-2">
                                        <span className="text-sm font-black text-slate-900">
                                            Activar Puente GlobalApp en esta PC
                                        </span>
                                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider ${
                                            enabled
                                                ? 'bg-emerald-600 text-white'
                                                : 'bg-slate-300 text-slate-700'
                                        }`}>
                                            {enabled ? 'ON' : 'OFF'}
                                        </span>
                                    </div>
                                    <p className="text-xs text-slate-600 leading-relaxed">
                                        {enabled
                                            ? 'Esta PC está escuchando solicitudes de tablets/web y ejecutará GlobalApp (Arco en C y fallback de partes).'
                                            : 'Desactivado (recomendado en oficinas y PCs personales). Las tareas se delegan a la PC de Quirófano habilitada.'}
                                    </p>
                                </div>

                                <button
                                    type="button"
                                    disabled={saving}
                                    onClick={handleToggle}
                                    aria-pressed={enabled}
                                    className={`w-14 h-7 rounded-full transition-all relative flex-shrink-0 disabled:opacity-60 ${
                                        enabled ? 'bg-emerald-600' : 'bg-slate-300'
                                    }`}
                                >
                                    <span className={`absolute top-1 left-1 w-5 h-5 bg-white rounded-full transition-all shadow-sm ${
                                        enabled ? 'translate-x-7' : ''
                                    }`} />
                                </button>
                            </div>

                            <div className={`flex flex-col md:flex-row md:items-center justify-between gap-4 p-5 rounded-2xl border ${
                                authState === 'auth_required'
                                    ? 'bg-rose-50 border-rose-200'
                                    : 'bg-indigo-50/50 border-indigo-200'
                            }`}>
                                <div className="space-y-1">
                                    <div className="flex items-center gap-2 flex-wrap">
                                        <span className="text-sm font-black text-slate-900">
                                            Sesión Web de GlobalApp
                                        </span>
                                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider ${
                                            authState === 'auth_required'
                                                ? 'bg-rose-600 text-white'
                                                : hasFreshCloudSession
                                                ? 'bg-emerald-600 text-white'
                                                : 'bg-slate-200 text-slate-700'
                                        }`}>
                                            {authState === 'auth_required'
                                                ? 'Requiere verificación'
                                                : hasFreshCloudSession
                                                ? 'Sesión compartida activa'
                                                : 'Sin sesión cloud'}
                                        </span>
                                    </div>
                                    <p className="text-xs text-slate-600 leading-relaxed">
                                        {authState === 'auth_required'
                                            ? (authMessage || 'GlobalApp pidió verificación humana (checkbox). Abrí la ventana visible para completar el ingreso y destrabar la cola.')
                                            : 'Abre Chrome en modo visible solo para iniciar sesión (y tildar el checkbox si aparece). La cookie se guarda y se comparte con Tablets, Web y Trípticos.'}
                                    </p>
                                    {cloudSessionAt && (
                                        <p className="text-[11px] text-slate-500">
                                            Última sesión guardada: {new Date(cloudSessionAt).toLocaleString('es-AR')}
                                        </p>
                                    )}
                                </div>

                                <button
                                    type="button"
                                    disabled={loggingIn}
                                    onClick={handleInteractiveLogin}
                                    className={`px-4 py-2.5 rounded-xl text-xs font-black uppercase tracking-wider flex items-center justify-center gap-2 transition-all flex-shrink-0 disabled:opacity-60 ${
                                        authState === 'auth_required'
                                            ? 'bg-rose-600 text-white hover:bg-rose-700 shadow-sm'
                                            : 'bg-indigo-600 text-white hover:bg-indigo-700 shadow-sm'
                                    }`}
                                >
                                    <span className={`material-symbols-outlined text-base ${loggingIn ? 'animate-spin' : ''}`}>
                                        {loggingIn ? 'sync' : 'login'}
                                    </span>
                                    <span>
                                        {loggingIn
                                            ? 'Esperando ingreso...'
                                            : authState === 'auth_required'
                                            ? 'Completar verificación ahora'
                                            : 'Iniciar / Renovar sesión'}
                                    </span>
                                </button>
                            </div>
                        </>
                    ) : (
                        <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-start gap-2.5">
                            <span className="material-symbols-outlined text-amber-600 text-lg mt-0.5">info</span>
                            <div>
                                El interruptor local y el botón de inicio de sesión visible se operan desde la app de escritorio en la <strong>PC de Quirófano</strong>.
                            </div>
                        </div>
                    )}

                    <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-start gap-2.5">
                        <span className="material-symbols-outlined text-amber-600 text-lg mt-0.5">info</span>
                        <div>
                            <strong>Recomendación:</strong> activar el puente únicamente en la PC dedicada de Quirófano. La ventana de login se abre solo cuando vence la sesión o GlobalApp pide verificación; no queda abierta de forma permanente.
                        </div>
                    </div>

                    <div className="pt-2 border-t border-slate-100 space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <h4 className="text-xs font-black text-slate-500 uppercase tracking-widest">
                                Estado Global del Puente (Red ITEO)
                            </h4>
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    onClick={handleDisconnectAll}
                                    disabled={disconnectingRemote}
                                    className="px-3 py-1.5 rounded-lg border border-rose-200 bg-rose-50 text-xs font-bold text-rose-700 hover:bg-rose-100 flex items-center gap-1.5 disabled:opacity-50"
                                >
                                    <span className="material-symbols-outlined text-sm">link_off</span>
                                    {disconnectingRemote ? 'Desconectando...' : 'Desconectar todas las PCs'}
                                </button>
                                <button
                                    type="button"
                                    onClick={() => refreshBridgeStatus()}
                                    disabled={loadingStatus}
                                    className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-bold text-slate-600 hover:bg-slate-50 flex items-center gap-1.5 disabled:opacity-50"
                                >
                                    <span className="material-symbols-outlined text-sm">refresh</span>
                                    {loadingStatus ? 'Consultando...' : 'Actualizar'}
                                </button>
                            </div>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-4 gap-3 text-xs">
                            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
                                <span className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">
                                    Puente activo en red
                                </span>
                                <span className={`font-black ${isRemoteOnline ? 'text-emerald-700' : 'text-amber-700'}`}>
                                    {isRemoteOnline ? 'Online' : 'Offline'}
                                </span>
                            </div>

                            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
                                <span className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">
                                    PC Conectada
                                </span>
                                <span className="font-bold text-slate-700 block truncate" title={parsedBridgeInfo.hostname || ''}>
                                    {isRemoteOnline && parsedBridgeInfo.hostname
                                        ? `${parsedBridgeInfo.hostname}${parsedBridgeInfo.username ? ` (${parsedBridgeInfo.username})` : ''}${parsedBridgeInfo.version ? ` · v${parsedBridgeInfo.version}` : ''}`
                                        : 'Ninguna'}
                                </span>
                            </div>

                            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
                                <span className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">
                                    Último latido
                                </span>
                                <span className="font-bold text-slate-700">
                                    {!parsedBridgeInfo.disconnected && bridgeStatus?.last_seen
                                        ? new Date(bridgeStatus.last_seen).toLocaleString('es-AR')
                                        : 'Sin registros'}
                                </span>
                            </div>

                            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
                                <span className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">
                                    Trabajos en cola
                                </span>
                                <span className="font-black text-slate-800">{pendingCount}</span>
                            </div>
                        </div>
                    </div>

                    {/* Estadísticas de Duración de Sesión y Verificación */}
                    <div className="pt-4 border-t border-slate-100 space-y-4">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                            <div>
                                <h4 className="text-xs font-black text-slate-500 uppercase tracking-widest flex items-center gap-1.5">
                                    <span className="material-symbols-outlined text-base text-indigo-600">monitoring</span>
                                    Estadísticas de Duración de Sesión y Verificación
                                </h4>
                                <p className="text-[11px] text-slate-400 mt-0.5">
                                    Mide cuánto dura cada sesión antes de caducar o pedir checkbox, más el TTL del token JWT.
                                </p>
                            </div>
                            <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-lg text-xs">
                                {[7, 14, 30].map((d) => (
                                    <button
                                        key={d}
                                        type="button"
                                        onClick={() => {
                                            setStatsDays(d);
                                            refreshBridgeStatus(d);
                                        }}
                                        className={`px-2.5 py-1 rounded-md font-bold transition-all ${
                                            statsDays === d
                                                ? 'bg-white text-indigo-700 shadow-sm'
                                                : 'text-slate-500 hover:text-slate-800'
                                        }`}
                                    >
                                        {d}d
                                    </button>
                                ))}
                            </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                            <div className="p-3.5 rounded-xl bg-indigo-50/60 border border-indigo-100">
                                <span className="block text-[10px] font-bold text-indigo-500 uppercase tracking-wider mb-1">
                                    Duración Real Promedio
                                </span>
                                <span className="text-lg font-black text-slate-900">
                                    {formatDurationSeconds(sessionStats?.avgDurationSec)}
                                </span>
                                <span className="block text-[11px] text-slate-500 mt-0.5">
                                    {sessionStats && sessionStats.sampleCount > 0
                                        ? `Mín ${formatDurationSeconds(sessionStats.minDurationSec)} · Máx ${formatDurationSeconds(sessionStats.maxDurationSec)} (${sessionStats.sampleCount} muestras)`
                                        : sessionStats?.currentSessionAgeSec !== null && sessionStats?.currentSessionAgeSec !== undefined
                                        ? `Sesión actual lleva ${formatDurationSeconds(sessionStats.currentSessionAgeSec)}`
                                        : 'Midiendo al acumular ciclos'}
                                </span>
                            </div>

                            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
                                <span className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">
                                    Vigencia Token (JWT)
                                </span>
                                <span className="text-lg font-black text-slate-900">
                                    {formatDurationSeconds(sessionStats?.tokenTtlSec)}
                                </span>
                                <span className="block text-[11px] text-slate-500 mt-0.5">
                                    {remainingExpSec !== null
                                        ? (remainingExpSec > 0 ? `Vence en ${formatDurationSeconds(remainingExpSec)}` : 'Token actual vencido')
                                        : 'Se detecta al iniciar sesión'}
                                </span>
                            </div>

                            <div className="p-3.5 rounded-xl bg-emerald-50/60 border border-emerald-100">
                                <span className="block text-[10px] font-bold text-emerald-600 uppercase tracking-wider mb-1">
                                    Reutilización de Sesión
                                </span>
                                <span className="text-lg font-black text-slate-900">
                                    {sessionStats?.reuseRatePct !== null && sessionStats?.reuseRatePct !== undefined
                                        ? `${sessionStats.reuseRatePct}%`
                                        : '—'}
                                </span>
                                <span className="block text-[11px] text-slate-500 mt-0.5">
                                    {`${sessionStats?.totalReused ?? 0} reutilizadas · ${sessionStats?.totalLogins ?? 0} logins`}
                                </span>
                            </div>

                            <div className="p-3.5 rounded-xl bg-rose-50/60 border border-rose-100">
                                <span className="block text-[10px] font-bold text-rose-500 uppercase tracking-wider mb-1">
                                    Verificación (Checkbox)
                                </span>
                                <span className="text-lg font-black text-slate-900">
                                    {sessionStats?.totalChallenges ?? 0}
                                </span>
                                <span className="block text-[11px] text-slate-500 mt-0.5">
                                    {sessionStats?.challengeRatePct !== null && sessionStats?.challengeRatePct !== undefined
                                        ? `${sessionStats.challengeRatePct}% de logins · ${sessionStats.totalExpirations} vencimientos`
                                        : `${sessionStats?.totalExpirations ?? 0} vencimientos registrados`}
                                </span>
                            </div>
                        </div>

                        {sessionStats && sessionStats.historicalDaily.length > 0 && (
                            <div className="rounded-xl border border-slate-200 overflow-hidden">
                                <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 text-[11px] font-black text-slate-600 uppercase tracking-wider">
                                    Historial Diario GlobalApp (Auditoría {statsDays}d)
                                </div>
                                <div className="overflow-x-auto max-h-56 overflow-y-auto">
                                    <table className="w-full text-xs text-left">
                                        <thead className="bg-slate-50/70 text-[10px] font-bold text-slate-400 uppercase border-b border-slate-100">
                                            <tr>
                                                <th className="px-3 py-2">Fecha</th>
                                                <th className="px-3 py-2 text-right">OK</th>
                                                <th className="px-3 py-2 text-right">Errores</th>
                                                <th className="px-3 py-2 text-right">Sesión Reutilizada</th>
                                                <th className="px-3 py-2 text-right">Nuevo Login</th>
                                                <th className="px-3 py-2 text-right">Checkbox / 429</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-slate-100">
                                            {sessionStats.historicalDaily.map((d) => (
                                                <tr key={d.day} className="hover:bg-slate-50/60">
                                                    <td className="px-3 py-1.5 font-bold text-slate-700">{d.day}</td>
                                                    <td className="px-3 py-1.5 text-right font-semibold text-emerald-700">{d.ok}</td>
                                                    <td className="px-3 py-1.5 text-right font-semibold text-rose-600">{d.errors}</td>
                                                    <td className="px-3 py-1.5 text-right text-slate-700">{d.reused}</td>
                                                    <td className="px-3 py-1.5 text-right text-slate-700">{d.newLogins}</td>
                                                    <td className="px-3 py-1.5 text-right font-bold text-amber-700">{d.challengesOr429}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        )}

                        {sessionStats && sessionStats.recentEvents.length > 0 && (
                            <div className="rounded-xl border border-slate-200 overflow-hidden">
                                <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 text-[11px] font-black text-slate-600 uppercase tracking-wider">
                                    Últimos Eventos de Sesión (Medición Exacta)
                                </div>
                                <div className="overflow-x-auto max-h-56 overflow-y-auto">
                                    <table className="w-full text-xs text-left">
                                        <thead className="bg-slate-50/70 text-[10px] font-bold text-slate-400 uppercase border-b border-slate-100">
                                            <tr>
                                                <th className="px-3 py-2">Hora</th>
                                                <th className="px-3 py-2">Evento</th>
                                                <th className="px-3 py-2">Origen</th>
                                                <th className="px-3 py-2 text-right">Duración</th>
                                                <th className="px-3 py-2">Detalle</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-slate-100">
                                            {sessionStats.recentEvents.map((ev) => {
                                                const badge = EVENT_LABELS[ev.event_type] || { label: ev.event_type, cls: 'bg-slate-100 text-slate-700' };
                                                return (
                                                    <tr key={ev.id} className="hover:bg-slate-50/60">
                                                        <td className="px-3 py-1.5 text-slate-500 whitespace-nowrap">
                                                            {new Date(ev.created_at).toLocaleString('es-AR')}
                                                        </td>
                                                        <td className="px-3 py-1.5">
                                                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${badge.cls}`}>
                                                                {badge.label}
                                                            </span>
                                                        </td>
                                                        <td className="px-3 py-1.5 text-slate-600 font-medium">
                                                            {ev.source}{ev.host_name ? ` (${ev.host_name})` : ''}
                                                        </td>
                                                        <td className="px-3 py-1.5 text-right font-semibold text-slate-700 whitespace-nowrap">
                                                            {formatDurationSeconds(ev.duration_seconds)}
                                                        </td>
                                                        <td className="px-3 py-1.5 text-slate-500 truncate max-w-[260px]" title={ev.detail || ''}>
                                                            {ev.detail || (ev.token_ttl_seconds ? `JWT TTL ${formatDurationSeconds(ev.token_ttl_seconds)}` : '—')}
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </motion.div>
    );
};

export default GlobalappBridgeTab;
