import React, { useEffect, useState } from 'react';
import { supabase } from '../src/lib/supabase';
import {
    GLOBALAPP_AUTH_STATE_EVENT,
    GLOBALAPP_BRIDGE_CONFIG_EVENT,
    GLOBALAPP_BRIDGE_ENABLED_KEY,
    GLOBALAPP_BRIDGE_STATUS_ID,
    GLOBALAPP_QUEUE_PENDING_STATUS,
    GlobalappAuthStatus,
    isLocalGlobalappBridgeEnabled,
    parseBridgeStatusInfo,
    triggerGlobalappInteractiveLogin
} from '../src/lib/globalappSync';

/**
 * Displays whether the Electron GlobalApp bridge PC is online
 * and alerts immediately if GlobalApp requires human verification / sign-in.
 */
export const GlobalappBridgeBadge: React.FC = () => {
    const isElectron = !!(window as any).electronAPI?.runGlobalappScraper;
    const [online, setOnline] = useState<boolean | null>(null);
    const [bridgeHostLabel, setBridgeHostLabel] = useState<string>('');
    const [pendingCount, setPendingCount] = useState<number>(0);
    const [localBridgeEnabled, setLocalBridgeEnabled] = useState<boolean>(() => isLocalGlobalappBridgeEnabled());
    const [authState, setAuthState] = useState<GlobalappAuthStatus>('ok');
    const [authMessage, setAuthMessage] = useState<string | null>(null);
    const [loggingIn, setLoggingIn] = useState<boolean>(false);

    useEffect(() => {
        let mounted = true;
        const checkStatus = async () => {
            try {
                const [{ data: statusRows }, { count }] = await Promise.all([
                    supabase
                        .from('globalapp_bridge_status')
                        .select('id, last_seen, host_info')
                        .in('id', [GLOBALAPP_BRIDGE_STATUS_ID, 'auth_state']),
                    supabase
                        .from('globalapp_sync_queue')
                        .select('id', { count: 'exact', head: true })
                        .in('status', [GLOBALAPP_QUEUE_PENDING_STATUS, 'pending'])
                ]);
                if (!mounted) return;
                const bridge = statusRows?.find((r: any) => r.id === GLOBALAPP_BRIDGE_STATUS_ID);
                const authRow = statusRows?.find((r: any) => r.id === 'auth_state');
                const parsedBridge = parseBridgeStatusInfo(bridge?.host_info);

                if (!parsedBridge.disconnected && bridge?.last_seen) {
                    const diffMs = Date.now() - new Date(bridge.last_seen).getTime();
                    setOnline(diffMs < 2 * 60 * 1000);
                    const hostLabel = [parsedBridge.hostname, parsedBridge.version ? `v${parsedBridge.version}` : '']
                        .filter(Boolean)
                        .join(' ');
                    setBridgeHostLabel(hostLabel);
                } else {
                    setOnline(false);
                    setBridgeHostLabel('');
                }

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
            } catch {
                if (mounted) setOnline(false);
            }
        };

        const handleConfigChange = () => {
            if (!mounted) return;
            setLocalBridgeEnabled(isLocalGlobalappBridgeEnabled());
            setTimeout(checkStatus, 800);
        };
        const handleAuthEvent = (e: Event) => {
            if (!mounted) return;
            const detail = (e as CustomEvent)?.detail;
            if (detail?.status === 'auth_required') {
                setAuthState('auth_required');
                setAuthMessage(detail?.message || null);
            } else if (detail?.status === 'ok') {
                setAuthState('ok');
                setAuthMessage(null);
            }
            setTimeout(checkStatus, 500);
        };
        const handleStorage = (e: StorageEvent) => {
            if (e.key === GLOBALAPP_BRIDGE_ENABLED_KEY) handleConfigChange();
        };

        checkStatus();
        const timer = setInterval(checkStatus, 30_000);
        window.addEventListener(GLOBALAPP_BRIDGE_CONFIG_EVENT, handleConfigChange);
        window.addEventListener(GLOBALAPP_AUTH_STATE_EVENT, handleAuthEvent);
        window.addEventListener('storage', handleStorage);
        return () => {
            mounted = false;
            clearInterval(timer);
            window.removeEventListener(GLOBALAPP_BRIDGE_CONFIG_EVENT, handleConfigChange);
            window.removeEventListener(GLOBALAPP_AUTH_STATE_EVENT, handleAuthEvent);
            window.removeEventListener('storage', handleStorage);
        };
    }, []);

    if (online === null) return null;

    if (authState === 'auth_required') {
        const canOpenLoginHere = isElectron && localBridgeEnabled;
        const handleOpenLogin = async () => {
            if (!canOpenLoginHere || loggingIn) return;
            setLoggingIn(true);
            try {
                const res = await triggerGlobalappInteractiveLogin();
                if (!res?.success && res?.error) {
                    alert(`⚠️ Inicio de sesión GlobalApp:\n${res.error}`);
                }
            } finally {
                setLoggingIn(false);
            }
        };

        const authTooltip = canOpenLoginHere
            ? (authMessage || 'GlobalApp pide verificación humana. Hacé clic para abrir la ventana de login y completar el ingreso.')
            : 'GlobalApp requiere iniciar sesión manualmente en la PC de Quirófano.';

        return (
            <button
                type="button"
                onClick={handleOpenLogin}
                disabled={!canOpenLoginHere || loggingIn}
                title={authTooltip}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold border shadow-sm transition-all ${
                    canOpenLoginHere
                        ? 'bg-rose-50 text-rose-700 border-rose-300 hover:bg-rose-100 cursor-pointer'
                        : 'bg-rose-50 text-rose-700 border-rose-200 cursor-default'
                }`}
            >
                <span className="w-2 h-2 rounded-full bg-rose-500 animate-ping" />
                <span>
                    {loggingIn
                        ? 'GlobalApp: Abriendo login...'
                        : canOpenLoginHere
                        ? 'GlobalApp: Iniciar sesión'
                        : 'GlobalApp: Requiere Login (Quirófano)'}
                </span>
                {pendingCount > 0 && (
                    <span className="ml-1 px-1.5 py-0.2 bg-rose-200 text-rose-900 rounded-full text-[10px]">
                        {pendingCount} en cola
                    </span>
                )}
            </button>
        );
    }

    const statusTooltip = isElectron && !localBridgeEnabled
        ? (online
            ? `Puente GlobalApp apagado en esta PC (delegado a ${bridgeHostLabel || 'PC Quirófano activa'})`
            : 'Puente GlobalApp apagado en esta PC y sin PC Quirófano conectada')
        : (online
            ? `Puente GlobalApp conectado (${bridgeHostLabel || 'PC Electron'})`
            : 'Puente GlobalApp desconectado: las cirugías quedarán en cola hasta que se conecte');

    return (
        <div
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border ${
                online
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : 'bg-amber-50 text-amber-700 border-amber-200'
            }`}
            title={statusTooltip}
        >
            <span
                className={`w-2 h-2 rounded-full ${
                    online ? 'bg-emerald-500' : 'bg-amber-500 animate-pulse'
                }`}
            />
            <span>GlobalApp: {online ? 'Online' : 'Offline'}</span>
            {pendingCount > 0 && (
                <span className="ml-1 px-1.5 py-0.2 bg-amber-200 text-amber-900 rounded-full text-[10px]">
                    {pendingCount} en cola
                </span>
            )}
        </div>
    );
};
