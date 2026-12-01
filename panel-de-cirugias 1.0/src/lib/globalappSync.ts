import { supabase } from './supabase';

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

        let anesthetistName = sx.anesthesiologist?.full_name || sx.anesthesiologist?.name || sx.anesthesiologist_name || '';
        let anesthetistLicense = sx.anesthesiologist?.license_number || '';
        if (!anesthetistName && sx.anesthesiologist_id && usersList) {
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

/** Persists a sync job into globalapp_sync_queue for atomic single-PC claim and notifies active bridges via broadcast. */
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
                status: 'pending'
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
            .select('last_seen')
            .eq('id', 'default')
            .maybeSingle();
        bridgeOnline = bridgeRow?.last_seen
            ? (Date.now() - new Date(bridgeRow.last_seen).getTime()) < 3 * 60 * 1000
            : false;
    } catch {
        // Fallback: still attempt broadcast if queue insert failed
    }

    if (bridgeOnline || !queueId) {
        try {
            const channel = supabase.channel('globalapp-sync-bridge');
            await channel.send({
                type: 'broadcast',
                event: 'RUN_GLOBALAPP_SYNC',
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

    // A. Acción exclusiva Arco en C (disparada tras 5 segundos de marcar el checkbox en vivo)
    if (action === 'arco_en_c_only') {
        const syncPayload = { ...payload, triggerPac: true };
        if (electronAPI && typeof electronAPI.runGlobalappScraper === 'function') {
            try {
                console.log('[GlobalappSync] Ejecutando scraper de Arco en C localmente en Electron (con PAC)...', syncPayload);
                const res = await electronAPI.runGlobalappScraper(syncPayload);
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
        if (electronAPI && typeof electronAPI.runGlobalappScraper === 'function') {
            try {
                console.log('[GlobalappSync] Ejecutando eliminación de Arco en C localmente en Electron...', syncPayload);
                const res = await electronAPI.runGlobalappScraper(syncPayload);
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
    // 1. Primary Path (Web, Tablet & Desktop): Direct Cloud Sync via Supabase Edge Function `globalapp-sync`
    try {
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
                if (electronAPI && typeof electronAPI.runGlobalappScraper === 'function') {
                    electronAPI.runGlobalappScraper(arcoPayload).then(async (arcoRes: any) => {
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
                if (electronAPI && typeof electronAPI.runGlobalappScraper === 'function') {
                    electronAPI.runGlobalappScraper(revertPayload).then(async (arcoRes: any) => {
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
            const isRateOrAuthLimit = /429|too many requests|error login globalapp|fetch failed|timeout|502|503|504/i.test(errStr);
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

    // 2. Fallback: If running inside Electron Desktop App, execute Playwright scraper locally
    if (electronAPI && typeof electronAPI.runGlobalappScraper === 'function') {
        try {
            console.log('[GlobalappSync] Ejecutando scraper localmente en Electron (fallback)...', payload);
            const res = await electronAPI.runGlobalappScraper(payload);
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
