import React, { useEffect, useRef, useState } from 'react';
import { supabase } from '../src/lib/supabase';
import {
    getLocalBridgeHostMeta,
    GLOBALAPP_AUTH_STATE_EVENT,
    GLOBALAPP_BRIDGE_CONFIG_EVENT,
    GLOBALAPP_BRIDGE_ENABLED_KEY,
    GLOBALAPP_BRIDGE_OWNER_EVENT,
    GLOBALAPP_BRIDGE_OWNER_ID,
    GLOBALAPP_BRIDGE_STATUS_ID,
    GLOBALAPP_BRIDGE_SYNC_EVENT,
    GLOBALAPP_QUEUE_PENDING_STATUS,
    isLocalGlobalappBridgeEnabled,
    logGlobalappAudit,
    runLocalGlobalappScraper,
    setGlobalappAuthState,
    setLocalGlobalappBridgeEnabled,
    syncLocalGlobalappBridgeFromAppConfig
} from '../src/lib/globalappSync';

/**
 * Background listener that runs only inside the Electron Desktop App
 * when the local GlobalApp bridge switch is explicitly enabled on this PC.
 * Receives Globalapp synchronization requests sent from Tablets / Web / non-bridge PCs
 * when a surgery is started, finished, or updated in the Technical Form.
 */
export const GlobalappBackgroundController: React.FC = () => {
    const isElectron = !!(window as any).electronAPI?.runGlobalappScraper;
    const [bridgeEnabled, setBridgeEnabled] = useState<boolean>(() => isLocalGlobalappBridgeEnabled());
    const processedRequestsRef = useRef<Set<string>>(new Set());
    const isRunningRef = useRef<boolean>(false);
    const authBlockedRef = useRef<boolean>(false);
    const bridgeEnabledRef = useRef<boolean>(bridgeEnabled);

    useEffect(() => {
        bridgeEnabledRef.current = bridgeEnabled;
    }, [bridgeEnabled]);

    useEffect(() => {
        if (!isElectron) return;
        const electronAPI = (window as any).electronAPI;
        if (!electronAPI?.onGlobalappAuthState) return;
        electronAPI.onGlobalappAuthState((data: { status?: string }) => {
            if (!bridgeEnabledRef.current) return;
            if (data?.status === 'auth_required') {
                authBlockedRef.current = true;
                setGlobalappAuthState('auth_required', 'GlobalApp solicitó verificación humana en PC Quirófano.');
            } else if (data?.status === 'ok') {
                authBlockedRef.current = false;
                setGlobalappAuthState('ok');
            }
        });
    }, [isElectron]);

    useEffect(() => {
        if (!isElectron) return;
        let mounted = true;

        syncLocalGlobalappBridgeFromAppConfig().then((enabled) => {
            if (mounted) setBridgeEnabled(enabled);
        });

        const handleConfigChange = () => {
            if (mounted) setBridgeEnabled(isLocalGlobalappBridgeEnabled());
        };
        const handleStorage = (e: StorageEvent) => {
            if (e.key === GLOBALAPP_BRIDGE_ENABLED_KEY && mounted) {
                setBridgeEnabled(isLocalGlobalappBridgeEnabled());
            }
        };

        window.addEventListener(GLOBALAPP_BRIDGE_CONFIG_EVENT, handleConfigChange);
        window.addEventListener('storage', handleStorage);
        return () => {
            mounted = false;
            window.removeEventListener(GLOBALAPP_BRIDGE_CONFIG_EVENT, handleConfigChange);
            window.removeEventListener('storage', handleStorage);
        };
    }, [isElectron]);

    useEffect(() => {
        if (!isElectron || !bridgeEnabled) return;

        const channel = supabase.channel('globalapp-sync-bridge');

        const upsertHeartbeat = async () => {
            try {
                const meta = await getLocalBridgeHostMeta();
                // Check remote bridge ownership: if explicitly cleared (null) or claimed by another PC, turn OFF locally
                if (meta.instanceId) {
                    const { data: ownerRow } = await supabase
                        .from('globalapp_bridge_status')
                        .select('host_info')
                        .eq('id', GLOBALAPP_BRIDGE_OWNER_ID)
                        .maybeSingle();
                    if (ownerRow?.host_info) {
                        try {
                            const ownerInfo = JSON.parse(ownerRow.host_info);
                            if ('ownerInstanceId' in ownerInfo && ownerInfo.ownerInstanceId !== meta.instanceId) {
                                console.warn('[GlobalappBridge] Puente desactivado por control remoto / cambio de PC activa.');
                                await setLocalGlobalappBridgeEnabled(false);
                                return;
                            }
                        } catch {
                            // ignore parse errors
                        }
                    }
                }
                await supabase.from('globalapp_bridge_status').upsert({
                    id: GLOBALAPP_BRIDGE_STATUS_ID,
                    last_seen: new Date().toISOString(),
                    host_info: JSON.stringify(meta)
                }, { onConflict: 'id' });
            } catch {
                // ignore heartbeat errors
            }
        };

        const executeClaimedSync = async ({
            queueId,
            attempts = 1,
            requestId,
            syncPayload,
            sourceLabel
        }: {
            queueId?: string | null;
            attempts?: number;
            requestId?: string;
            syncPayload: any;
            sourceLabel: string;
        }) => {
            isRunningRef.current = true;
            try {
                console.log(`[GlobalappBridge] Ejecutando sincronización (${sourceLabel}):`, syncPayload);
                const res = await runLocalGlobalappScraper((window as any).electronAPI, syncPayload);

                if (res?.success) {
                    authBlockedRef.current = false;
                } else if (res?.authRequired) {
                    authBlockedRef.current = true;
                }

                if (queueId) {
                    const keepPendingForAuth = Boolean(res?.authRequired && attempts < 5);
                    await supabase
                        .from('globalapp_sync_queue')
                        .update({
                            status: res?.success ? 'done' : (keepPendingForAuth ? GLOBALAPP_QUEUE_PENDING_STATUS : 'error'),
                            last_error: res?.success ? null : (res?.error || 'Error desconocido'),
                            updated_at: new Date().toISOString()
                        })
                        .eq('id', queueId);
                }

                let updatedAt: string | null = null;
                if (res?.success) {
                    if (syncPayload.action === 'arco_en_c_revert') {
                        const { data: upRow } = await supabase
                            .from('surgery_forms')
                            .upsert({
                                surgery_id: syncPayload.surgeryId,
                                arco_en_c: false,
                                arco_en_c_synced: false,
                                updated_at: new Date().toISOString()
                            }, { onConflict: 'surgery_id' })
                            .select('updated_at')
                            .maybeSingle();
                        updatedAt = upRow?.updated_at ?? null;
                    } else if (syncPayload.arcoEnC || syncPayload.action === 'arco_en_c_only') {
                        const { data: upRow } = await supabase
                            .from('surgery_forms')
                            .upsert({
                                surgery_id: syncPayload.surgeryId,
                                arco_en_c: true,
                                arco_en_c_synced: true,
                                updated_at: new Date().toISOString()
                            }, { onConflict: 'surgery_id' })
                            .select('updated_at')
                            .maybeSingle();
                        updatedAt = upRow?.updated_at ?? null;
                    }
                } else if (syncPayload.action === 'arco_en_c_only') {
                    const { data: upRow } = await supabase
                        .from('surgery_forms')
                        .upsert({
                            surgery_id: syncPayload.surgeryId,
                            arco_en_c: false,
                            arco_en_c_synced: false,
                            updated_at: new Date().toISOString()
                        }, { onConflict: 'surgery_id' })
                        .select('updated_at')
                        .maybeSingle();
                    updatedAt = upRow?.updated_at ?? null;
                }

                try {
                    await channel.send({
                        type: 'broadcast',
                        event: 'GLOBALAPP_SYNC_RESULT',
                        payload: {
                            requestId,
                            queueId,
                            surgeryId: syncPayload.surgeryId,
                            action: syncPayload.action,
                            updatedAt,
                            result: res
                        }
                    });
                } catch (bErr) {
                    console.error('[GlobalappBridge] Error broadcasting resultado:', bErr);
                }

                await logGlobalappAudit({
                    surgeryId: syncPayload.surgeryId,
                    userName: sourceLabel,
                    auditAction: res?.success ? 'SYNC_GLOBALAPP' : 'SYNC_GLOBALAPP_ERROR',
                    syncAction: String(syncPayload.action),
                    payload: syncPayload,
                    result: res,
                    description: res?.success
                        ? `Sincronización Globalapp (${String(syncPayload.action).toUpperCase()} - ${res.mode || 'ok'}) completada para ${syncPayload.patientName || ''} (DNI ${syncPayload.patientDni || ''}).`
                        : `Error en sincronización Globalapp (${String(syncPayload.action).toUpperCase()}): ${res?.error || 'Desconocido'}`
                });
            } catch (err: any) {
                if (queueId) {
                    await supabase
                        .from('globalapp_sync_queue')
                        .update({ status: 'error', last_error: err?.message || 'Excepción', updated_at: new Date().toISOString() })
                        .eq('id', queueId);
                }
                console.error('[GlobalappBridge] Error ejecutando scraper:', err);
            } finally {
                isRunningRef.current = false;
            }
        };

        const processQueue = async () => {
            if (isRunningRef.current || authBlockedRef.current) return;
            try {
                const { data: pending } = await supabase
                    .from('globalapp_sync_queue')
                    .select('*')
                    .in('status', [GLOBALAPP_QUEUE_PENDING_STATUS, 'pending'])
                    .order('created_at', { ascending: true })
                    .limit(5);

                if (!pending || pending.length === 0) return;

                for (const item of pending) {
                    if (isRunningRef.current || authBlockedRef.current) break;

                    // Atomic claim: only one Electron PC can transition status from pending_v2/pending -> processing
                    const nextAttempts = (item.attempts || 0) + 1;
                    const { data: claimed } = await supabase
                        .from('globalapp_sync_queue')
                        .update({ status: 'processing', attempts: nextAttempts, updated_at: new Date().toISOString() })
                        .eq('id', item.id)
                        .in('status', [GLOBALAPP_QUEUE_PENDING_STATUS, 'pending'])
                        .select('*')
                        .maybeSingle();

                    if (!claimed) continue;

                    await executeClaimedSync({
                        queueId: claimed.id,
                        attempts: claimed.attempts || nextAttempts,
                        syncPayload: claimed.payload,
                        sourceLabel: 'Puente Globalapp (Cola)'
                    });
                }
            } catch {
                // ignore queue poll errors
            }
        };

        const handleAuthStateEvent = (e: Event) => {
            const detail = (e as CustomEvent)?.detail;
            if (detail?.status === 'auth_required') {
                authBlockedRef.current = true;
            } else if (detail?.status === 'ok') {
                authBlockedRef.current = false;
                processQueue();
            }
        };
        window.addEventListener(GLOBALAPP_AUTH_STATE_EVENT, handleAuthStateEvent);

        upsertHeartbeat();
        processQueue();
        const heartbeatTimer = setInterval(upsertHeartbeat, 60_000);
        const queueTimer = setInterval(processQueue, 30_000);

        // KEEP-ALIVE (2026-12-04): el JWT de GlobalApp dura 3600s. Cada 40 min, si la PC está libre y
        // la sesión no está bloqueada, se navega con la sesión vigente para que GlobalApp la renueve.
        // Nunca intenta login: si ya venció, marca auth_required y espera el ingreso humano.
        const runKeepAlive = async () => {
            if (isRunningRef.current || authBlockedRef.current || !bridgeEnabledRef.current) return;
            isRunningRef.current = true;
            try {
                const res = await runLocalGlobalappScraper((window as any).electronAPI, { action: 'keepalive', showBrowser: false });
                console.log('[GlobalappBridge] Keep-alive:', res?.success ? 'sesión renovada' : (res?.error || 'falló'));
            } catch (err) {
                console.warn('[GlobalappBridge] Error en keep-alive:', err);
            } finally {
                isRunningRef.current = false;
            }
        };
        const keepAliveTimer = setInterval(runKeepAlive, 40 * 60_000);

        const handleBroadcastSync = async (msg: any) => {
            const { requestId, queueId, syncPayload } = msg.payload || {};
            if (!syncPayload || !syncPayload.surgeryId) return;

            if (queueId) {
                if (isRunningRef.current || authBlockedRef.current) return;

                const { data: claimed } = await supabase
                    .from('globalapp_sync_queue')
                    .update({ status: 'processing', attempts: 1, updated_at: new Date().toISOString() })
                    .eq('id', queueId)
                    .in('status', [GLOBALAPP_QUEUE_PENDING_STATUS, 'pending'])
                    .select('*')
                    .maybeSingle();

                if (!claimed) return;

                await executeClaimedSync({
                    queueId: claimed.id,
                    attempts: claimed.attempts || 1,
                    requestId,
                    syncPayload: claimed.payload || syncPayload,
                    sourceLabel: 'Puente Globalapp (Tablet -> PC)'
                });
                return;
            }

            if (requestId && processedRequestsRef.current.has(requestId)) {
                return;
            }
            if (requestId) {
                processedRequestsRef.current.add(requestId);
            }

            while (isRunningRef.current) {
                await new Promise((r) => setTimeout(r, 1500));
            }

            await executeClaimedSync({
                requestId,
                syncPayload,
                sourceLabel: 'Puente Globalapp (Tablet -> PC)'
            });
        };

        channel
            .on('broadcast', { event: GLOBALAPP_BRIDGE_SYNC_EVENT }, handleBroadcastSync)
            .on('broadcast', { event: 'RUN_GLOBALAPP_SYNC' }, handleBroadcastSync)
            .on('broadcast', { event: GLOBALAPP_BRIDGE_OWNER_EVENT }, async (msg: any) => {
                const targetOwner = msg?.payload?.ownerInstanceId;
                const meta = await getLocalBridgeHostMeta();
                if (meta.instanceId && targetOwner !== meta.instanceId) {
                    console.warn('[GlobalappBridge] Desconectado por cambio de dueño remoto:', targetOwner);
                    await setLocalGlobalappBridgeEnabled(false);
                }
            })
            .subscribe();

        return () => {
            clearInterval(heartbeatTimer);
            clearInterval(queueTimer);
            clearInterval(keepAliveTimer);
            window.removeEventListener(GLOBALAPP_AUTH_STATE_EVENT, handleAuthStateEvent);
            supabase.removeChannel(channel);
        };
    }, [isElectron, bridgeEnabled]);

    return null;
};

