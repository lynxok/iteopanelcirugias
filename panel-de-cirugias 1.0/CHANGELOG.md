# CHANGELOG

## v3.13.76 (2026-12-04)
- **Fix sesión GlobalApp que se perdía tras el login en ventana Electron (`globalapp_scraper.py`, `main.cjs`)**: al restaurar la sesión se eliminan todos los `token` viejos del perfil de Playwright (convivían con el nuevo en otro dominio y GlobalApp tomaba el vencido) y se copia también el `localStorage` de la ventana de login.

## v3.13.75 (2026-12-04)
- Re-publicación con login de GlobalApp en ventana Electron (`main.cjs`, `preload.cjs`) y scraper sin intentos en `/login`; la `v3.13.74` instalada antes no lo incluía.

## v3.13.74 (2026-12-04)
- **GlobalApp: todo el tráfico sale por la PC Quirófano (`src/lib/globalappSync.ts`)**:
    * Nuevo flag `GLOBALAPP_CLOUD_DIRECT = false`: Web/Tablet ya no invocan la Edge `globalapp-sync` (IPs de Supabase `sa-east-1` reciben 429 de Cloudflare); encolan en `globalapp_sync_queue` (`pending_v2`) y la PC Quirófano ejecuta desde la IP fija de la clínica.
- **Keep-alive de sesión GlobalApp (`globalapp_scraper.py`, `components/GlobalappBackgroundController.tsx`)**:
    * Nueva acción `keepalive`: cada 40 min, si el puente está libre y la sesión vigente, navega con la sesión actual para que GlobalApp renueve el JWT (TTL 3600s) y lo comparte en `cloud_session`. Nunca toca `/login`; si ya venció marca `auth_required`.
- **Login de GlobalApp en ventana Electron (`main.cjs`, `preload.cjs`, `src/lib/globalappSync.ts`, `globalapp_scraper.py`)**:
    * El login humano ya no se hace en el Chrome de Playwright (Turnstile lo rechaza aun con intervención humana): el aviso rojo de GlobalApp abre un `BrowserWindow` común (`persist:globalapp-login`); al ingresar se toma la cookie `token`, se escribe `globalapp_session.json` y se comparte en `cloud_session`.
    * El scraper ya no intenta loguear en `/login`: si la sesión venció, devuelve `authRequired` al instante; el token del archivo siempre pisa al del perfil de Playwright.
- **Edge `globalapp-sync` v10**: `findPatient()` ya no devuelve falso "Paciente no encontrado" ante 429/5xx/HTML; responde `GlobalApp no disponible (HTTP …)` con `retryable: true`, que el cliente deriva a PC Quirófano.

## v3.13.40 (2026-11-11)
- **Corrección de Modalidad Quirúrgica en Sincronizador GlobalApp (`src/lib/globalappSync.ts`, `globalapp_scraper.py`)**:
    * **Desacople de Cirugía de Guardia de Modalidad Ambulatoria**:
        - Eliminación de la regla que forzaba `isAmbulatory: true` ante `is_guardia === true`. Las cirugías originadas en guardia que son internaciones ahora conservan estrictamente su modalidad `Int`.
        - Sincronización fidedigna en GlobalApp seleccionando `Int` y vinculando automáticamente la internación activa del paciente en el combobox contiguo (`check_and_select_internacion_modalidad`).
- **Ajustes Críticos de Estabilidad y Precisión Operativa en Planificación (`pages/Kanban.tsx`)**:
    * **Corrección de Interpolación JSX en Badge de Internación**:
        - Corrección en badge de internación en 3 a 7 días con material pendiente, asegurando renderizado directo JSX `{authDiffDays}` sin el caracter literal `$`.
    * **Recarga en Tiempo Real Silenciosa y Sin Pérdida de Scroll**:
        - Desacoplamiento de `setLoading(true)` para que aplique únicamente en carga inicial sin datos ni caché (`patients.length === 0 && !kanbanCache`).
        - Las recargas disparadas por Realtime o acciones de usuario ahora son silenciosas mediante el estado `refreshing` y la barra de progreso superior, preservando intacto el scroll de la página y evitando el flash "Cargando planificación...".
        - Desvinculación de la consulta histórica de ortopedia del listener de Realtime (se ejecuta al montar y con intervalo periódico cada 10 minutos).
    * **Paginación y Muestra Real en Histórico de Respuesta de Ortopedia**:
        - Paginación automática con `.range()` para superar el límite estricto de 1000 registros de Supabase y traer el 100% de los datos de los últimos 12 meses (>1000 cirugías).
        - Filtrado estricto de cirugías que efectivamente requirieron material (`requires_prosthesis === true` o `surgery_materials.length > 0`).
        - Inclusión en UI del total de casos evaluados: `"(sobre N cirugías)"`.
    * **Restricción Estricta de Excepción en Listas para Programar (`isReadyForScheduling`)**:
        - La excepción que habilita ingresar a "Listas para programar" con material pendiente aplica exclusivamente a cirugías de prioridad `'Alta'` (emergencia).
        - Las cirugías `'Urgente'` con material pendiente siguen su curso regular por etapas de cobertura (a/b/c/d/e) hasta contar con validación de materiales.
    * **Cierre Rápido Blindado y Liquidación de Técnicas**:
        - Eliminación del modal `confirm()` nativo y agregado de dos botones explícitos: `"Abrir ficha para cargarla"` y `"Cerrar sin técnica"`.
        - Al elegir `"Cerrar sin técnica"`, se requiere confirmación explícita advirtiendo que la cirugía no será imputada en la liquidación de ninguna instrumentadora.
        - Selector estricto `<select>` con el listado oficial de colaboradoras (`collaboratorsList`), evitando discrepancias tipográficas que impidan el cobro de honorarios en `TecnicoPanel.tsx`, con fallback visual si la cirugía ya tenía una instrumentadora asignada fuera del listado.

## v3.13.39 (2026-11-11)
- **Reestructuración Integral del Tablero de Planificación (`pages/Kanban.tsx`, `components/surgery-detail/PatientSection.tsx`)**:
    * **Fecha Autorizada de Internación y Alertas**:
        - Clarificación de label en Ficha Clínica a "Fecha autorizada de internación" (`surgeries.authorization_date`), con soporte explícito para fechas futuras sin restricciones erróneas.
        - Tarjeta: badge de internación con fecha local ("Internación: dd/mm") y aviso de proximidad `(hoy)` o `(en N días)`.
        - Reemplazo de demora post-autorización por alertas precisas con material pendiente: internación en $\le 2$ días o vencida (rojo), y en 3 a 7 días (ámbar).
        - Pestaña Pendientes Ortopedia: métrica interactiva "Internación en $\le 7$ días con material pendiente" (clickeable para filtrar) y cálculo del histórico de respuesta en últimos 12 meses sobre base de datos (con status `completed`) junto al `% validadas antes de internación`.
    * **Protocolo ART de 6 Días Corridos**:
        - Detección de ART basada en `quirofano.coverages.type = 'ART'` con fallback por palabra completa `\bART\b` (evitando colisión con "PARTICULAR").
        - Columna de ART y Particulares en Ranking visible sin requerir fecha de autorización.
        - Badges dinámicos: "ART · día N de 6" (0–3 verde, 4–5 ámbar, 6 rojo, $\ge 7$ rojo animado "ART vencida hace N días"). Orden: urgentes, ART por días restantes, Particulares por antigüedad.
    * **Prioridad Universal de Urgencias y Emergencias**:
        - Ordenamiento `byUrgencyThen` aplicado en todas las vistas, columnas y secciones (Urgente y Alta primero).
        - Borde lateral rojo en tarjeta prioritario sobre el naranja de OSER.
    * **Flujo Pre-Quirúrgico en 7 Etapas Excluyentes (a..g)**:
        - Cada cirugía activa pertenece exactamente a una sola etapa: a) OSER sin aprobar material, b) OSER material aprobado (Capital), c) Otras coberturas autorizadas sin fecha, d) Sin autorización de internación, e) ART y Particulares sin fecha, f) Listas para programar, g) Con fecha asignada ($\ge \text{hoy}$).
        - Eliminación de secciones redundantes de bloqueos y reemplazo por chips de filtrado rápido ("Falta material", "Falta exámenes", "Falta quirófano", "Operan en $\le 7$ días").
        - Bloque de cabecera "Atención Inmediata" en tabla compacta para cirugías críticas en próximos 7 días con pendientes, ART críticas e internaciones urgentes.
        - Resumen de Estado responsive (2 columnas en móviles/tablets, 4 en desktop) con tarjetas interactivas vinculadas a los filtros rápidos.
    * **Corrección de Datos y Visualización**:
        - Ordenamiento por antigüedad corregido utilizando `createdAtRaw` (ISO) en lugar de cadenas locales.
        - Incorporación de `oser_status` en la consulta para visualización de "Cerrada OSER".
        - Cálculo de edad real considerando mes y día de nacimiento.
        - Fijación de zona horaria de Buenos Aires (`localTodayStr`) en comparación de fechas y pasadas sin cerrar.
        - Formateo consistente de fechas en formato `dd/mm` / `dd/mm/aaaa` y nombres en Title Case.
        - Buscador ampliado a cirujano, procedimiento y cobertura médica.
    * **Auditoría y Operatoria Segura**:
        - Actualización en tiempo real sin bloqueo de caché (debounce 1s con `forceRefresh = true`).
        - Modal de "Baja Definitiva" con motivo obligatorio, auditoría y notificación al proveedor.
        - Visualización de motivo, observaciones y tiempo de suspensión en suspendidas.
        - Cierre rápido sin horarios inventados precargados, validación de orden horario con confirmación de medianoche y registro de técnica/instrumentadora.
        - Corrección en botón "Reprogramar" para navegar a la ficha quirúrgica correspondiente.
        - Eliminación de excepción que forzaba falsamente material `OK` en emergencias; visualización de estado real y aviso en tarjeta.

## v3.13.38 (2026-11-11)
- **Vinculación y Verificación Automática de Internación Activa en GlobalApp (`globalapp_scraper.py`)**:
    * **Selector Contiguo a Tipo (Modalidad `Int`)**:
        - Detección reactiva de modalidad `Int` al crear o actualizar partes quirúrgicos.
        - Inspección automática del selector de internación contiguo (`#vs5__combobox` / hermano en grilla de Tipo).
        - Si la cirugía ya contaba con una internación vinculada (`.vs__selected`), se preserva sin alteraciones.
        - Si no está asociada, despliega las opciones y selecciona la internación activa del paciente.
        - Si el paciente aún no fue ingresado a piso/habitación en GlobalApp, emite aviso informativo en log y repliega el selector limpiamente sin bloquear el guardado.


## v3.13.36 (2026-11-11)
- **Corrección de Nombres de Pacientes y Búsqueda Integral en Panel de Técnicos (`TecnicoPanel.tsx`)**:
    * **Resolución de Nombres en Modal Manual**:
        - Corrección en la extracción del nombre del paciente (`s.patient?.full_name` en lugar de `.name`), eliminando la visualización forzada de "Paciente sin nombre" en la totalidad de opciones del modal.
        - Implementación de helper robusto `getSurgeryPatientName` con soporte para objetos directos, arrays de relaciones de Supabase y fallbacks sanitizados.
    * **Ampliación de Cirugías del Período Realizadas**:
        - Reemplazo del filtro estricto `.eq('status', 'completed')` por `.or('status.eq.completed,actual_start_time.not.is.null')` con exclusión explícita de intervenciones suspendidas/canceladas para permitir la selección de cualquier cirugía efectivamente realizada en el mes.
    * **Buscador en Tiempo Real en Modal de Cirugías Manuales**:
        - Agregado input reactivo con filtrado por paciente, procedimiento/código o fecha.
        - Contador dinámico de resultados disponibles y tarjeta interactiva de vista previa con detalles de horario de inicio real.

## v3.13.35 (2026-11-10)
- **Validación Estricta de Identidad y Doble Factor en GlobalApp (`globalapp_scraper.py`, `SurgeryForm.tsx`, `globalappSync.ts`)**:
    * **Doble Chequeo Clínico (DNI Exacto + Nombre/Apellido)**:
        - Match numérico estricto con límite de frontera (`rf'(?<!\d){clean_dni}(?!\d)'`), normalizando puntos o comas (`34.123.456` $\rightarrow$ `34123456`).
        - Validación por intersección de tokens de nombre y apellido: tolera omisión de segundos nombres o inversión de orden, pero bloquea inmediatamente si el DNI pertenece a otra persona en GlobalApp.
    * **Protección al Crear y Buscar Cirugía (`Quirófanos`)**:
        - Eliminado fallback por coincidencia laxa de nombre; si no hay coincidencia exacta del paciente en el padrón de GlobalApp, se aborta y alerta al usuario sin tocar ninguna ficha.
    * **Carga y Reversión Segura de Arco en C (`Internaciones`)**:
        - Inspección celda por celda en la grilla de internaciones; se interactúa únicamente con el botón "Prestaciones" de la fila con match exacto de DNI y apellido.
        - Notificación modal emergente (`alert`) ante fallos o discrepancias, cancelando el checkbox y asegurando persistencia de `arco_en_c: false, arco_en_c_synced: false`.
    * **Puente Bidireccional Tablet ◄► PC de Quirófano**:
        - El controlador de fondo en Electron retransmite el evento `GLOBALAPP_SYNC_RESULT` por Supabase Broadcast para actualizar el estado y notificar en vivo a tablets y clientes web.

## v3.13.34 (2026-11-10)
- **Validación Activa de DNI y Read-Back en Admisión de Cirugías**:
    * Input sanitizado (solo dígitos, formato visual con miles, semáforo en tiempo real).
    * Detección reactiva de paciente existente en base de datos con autocompletado para evitar duplicados.
    * Modal de confirmación activa de identidad del paciente antes de crear la solicitud.

## v3.13.33 (2026-11-06)
- **Restricción de Ventana de Firma Digital de Técnicos (`TecnicoPanel.tsx`)**:
    * **Apertura a partir del 1° Día Hábil del Mes Siguiente**: La emisión de conformidad (firma) para un período liquidado solo se habilita a partir del primer día hábil del mes inmediatamente posterior (excluyendo fines de semana y feriados).
    * **Protección contra Firmas Prematuras**: Se impide firmar el mes en curso o períodos futuros mientras no hayan concluido administrativamente.
    * **Bloqueo Visual y en Lógica**: En lugar del botón de firma, el panel exhibe el estado *"Firma no habilitada - Período en curso"* indicando la fecha exacta en que se desbloqueará la firma (`signingWindowInfo.formattedOpeningDate`), reforzado con una guarda de validación en `handleGiveConsent`.


## v3.13.32 (2026-11-06)
- **Desglose Interactivo Detallado (Drill-Down) en Comparativa de Liquidación (`TecnicoPanel.tsx`)**:
    * **Filas Clickeables e Interactivas**: Al hacer clic sobre cualquier concepto del "Resumen Comparativo de Cambios en la Liquidación" (Cirugías, Guardias o Asistencia), la tabla despliega un acordeón detallado con el desglose exacto de altas, bajas y modificaciones.
    * **Detalle Quirúrgico de Cirugías**:
        - Listado de cirugías descontadas a $0 por falta de fichada en día hábil (mostrando Fecha, Hora, Paciente, Procedimiento, Monto anterior e impacto negativo).
        - Cirugías agregadas con posterioridad a la última firma (con impacto positivo).
        - Cirugías eliminadas / desasignadas (con impacto negativo).
        - Cirugías manuales pendientes o rechazadas.
    * **Detalle de Guardias**: Desglose de días hábiles equivalentes, fines de semana, feriados computados y comparación de totales y tarifas aplicadas.
    * **Detalle de Asistencia**: Desglose de horas computadas, tarifa horaria, días registrados y advertencias de ciclos abiertos / omisiones de salida.
    * **Snapshot Profundo Persistente**: A partir de esta versión, la firma digital almacena en `audit_logs` (`meta.surgeries_detail`, `meta.attendance_detail`, `meta.guards_detail`) la lista completa de intervenciones y marcas horarias para comparativas 100% exactas ítem por ítem en cualquier período.

## v3.13.31 (2026-11-06)
- **Fichada Obligatoria para Cómputo de Cirugías en Días Hábiles (`TecnicoPanel.tsx`)**:
    * **Exigencia de Asistencia Efectiva**: De lunes a viernes no feriados, las cirugías asignadas a un técnico solo suman a la liquidación si el profesional se encontraba fichado en el horario de inicio de la intervención (`isTecnicoPresentForSurgery`) o con ingreso registrado en la fecha.
    * **Excepción Fines de Semana y Feriados**: Sábados, domingos y feriados nacionales/sanidad (`holidaysSet`) están exentos del requisito de fichada para liquidar cirugías de guardia.
    * **Visualización en Grilla**: Si falta la marca de asistencia, la cirugía figura con **"$0"** y la advertencia roja **"Sin fichada (Est. $X)"** con tooltip explicativo. El total acumulado no la contempla hasta que el SuperAdmin registre la asistencia manual justificada.
    * **Depuración de Grilla Mensual y Comparador Paralelo**: Consolidación a una única grilla de control de presencia y activación garantizada del cuadro comparativo en columnas paralelas ante diferencias de liquidación con la conformidad previa.

## v3.13.16 (2026-10-15)
- **Filtro Desplegable por Médico en Listado General (`SurgeryList.tsx`)**:
    * **Selector de Cirujano**: Nuevo filtro desplegable `Médico` en la barra de filtros del Listado General (`/surgeries`) que agrupa a todos los profesionales intervinientes de forma ordenada alfabéticamente.
    * **Compatibilidad con Exportación**: El archivo `.xlsx` descargado refleja fielmente la combinación de filtros de Médico, Año, Cobertura, Ortopedia y Estado.

## v3.13.15 (2026-10-15)
- **Búsqueda Inteligente Bidireccional por Códigos Equivalentes de Nomenclador (`SurgeryList.tsx`)**:
    * **Resolución Automática OSER ⇄ AOTER**: Al buscar cualquier código de práctica médica (ej. `122.08.03` de OSER o `RO.08.03` de AOTER), el sistema consulta automáticamente la tabla de equivalencias y localiza todas las cirugías relacionadas independientemente del código o nomenclatura con que hayan sido cargadas.
    * **Coincidencia Normalizada**: Tolerancia a puntos, espacios y guiones en códigos tanto en el texto ingresado como en el procedimiento quirúrgico registrado.

## v3.13.14 (2026-10-15)
- **Exportación General a Excel (.xlsx), Filtro por Año y Soporte de Historia Clínica (`SurgeryList.tsx`)**:
    * **Exportación Directa a Excel**: Botón "Exportar Excel (N)" en la cabecera del Listado General (`/surgeries`) para descargar instantáneamente las cirugías según los filtros activos.
    * **Columnas Exportadas**: Fecha, Hora, Paciente, DNI, Nº Historia Clínica (`medical_record_number`), NUC, Cobertura, Procedimiento, Diagnóstico, Cirujano, Ortopedia, Quirófano y Estado.
    * **Filtro de Año Quirúrgico**: Selector desplegable dinámico para filtrar cirugías por año calendario (ej. 2026, 2025, etc.).
    * **Búsqueda Integral con Historia Clínica**: Inclusión de coincidencia por H.C. en el buscador universal y badge visual `HC` en tarjetas de escritorio y móviles.

## v3.12.8 (2026-09-25)
- **Estadísticas de Internación y Ocupación de Habitaciones (`HospitalizationStats.tsx`)**:
    * **Visualización Completa de Habitaciones**: Se removió el recorte de top 5 en el gráfico de torta de "Habitaciones más utilizadas", garantizando que todas las habitaciones de la clínica (incluida la Habitación 2 / Suite) aparezcan listadas.
    * **Claridad en Registros sin Cama**: Se renombró la categoría `"Desconocida"` por `"Sin Cama Asignada"` para reflejar con precisión clínica aquellas admisiones sin cama asignada.
    * **Mejora en Leyenda Visual**: Se optimizó el ancho máximo de las etiquetas en la leyenda para evitar truncamientos y permitir lectura fluida de cada sala.

## v3.12.7 (2026-09-24)
- **Normalización de Formato y Persistencia Multi-Nomenclador**:
    * Saneamiento y estandarización del almacenamiento delimitado por comas (`AOTER,NEUROCIRUG_A`) para máxima compatibilidad con Supabase y PostgREST.
    * Garantía de concurrencia y no desasociación en el modal de gestión de catálogos y coberturas.

## v3.12.6 (2026-09-24)
- **Actualización y Distribución Multi-Nomenclador**:
    * Sincronización completa de binarios e instalador NSIS para la suite de nomencladores dinámicos y asignación múltiple por cobertura médica.

## v3.12.5 (2026-09-24)
- **Soporte de Múltiples Nomencladores Simultáneos por Cobertura**:
    * **Asociación Multi-Nomenclador**: Cada cobertura médica puede tener activos múltiples nomencladores en simultáneo (ej. `AOTER + Neurocirugía`, `OSER + Neurocirugía`).
    * **No Destructivo**: La asociación de un nuevo catálogo a todas o varias coberturas suma el nomenclador a las coberturas seleccionadas sin desasociar ni sobrescribir los otros catálogos que ya tenían.
    * **Modal de Coberturas**: Selector con checkboxes interactivos para activar o desactivar cada catálogo para una cobertura individual.
    * **Búsqueda Quirúrgica Unificada**: El buscador de prácticas consulta y sugiere simultáneamente todas las prácticas pertenecientes a cualquiera de los nomencladores habilitados para la cobertura del paciente.

## v3.12.4 (2026-09-24)
- **Gestión Integral de Nomencladores y Asociación de Coberturas Médicas**:
    * **Catálogos Dinámicos de Nomencladores (`Settings.tsx`, `NomencladorTab.tsx`, `ManageCatalogsModal.tsx`)**:
        - Posibilidad de crear, editar y suprimir nomencladores médicos adicionales además de los base (`AOTER`, `OSER`, `NN`), asignando nombres, descripciones y paletas de color identificatorias.
    * **Asociación Masiva e Individual en 1 Clic**:
        - Herramienta rápida para vincular catálogos a "Todas las coberturas", "Ninguna" o mediante selección interactiva individual con buscador en vivo.
    * **Búsqueda Quirúrgica y Autocompletado Dinámico (`ClinicalDetailsSection.tsx`, `NomencladorSelectorModal.tsx`)**:
        - Autodetección del nomenclador asignado a la cobertura del paciente para filtrar códigos y sugerencias en tiempo real tanto en la ficha clínica como en el buscador general de prácticas.
        - Compatibilidad retroactiva completa con el modo combinado general (`AOTER + NN`).

## v3.12.3 (2026-09-22)
- **Módulo de Facturación y Dashboard Estadístico (`Billing.tsx`)**:
    * **Corrección y Alineación de Curvas en Dashboard Estadístico**:
        - Sincronización estricta de las curvas temporales con el universo filtrado (`filteredPlanilla`), respetando filtros por buscador, paciente, profesional o cobertura.
        - Redefinición lógica de la serie temporal: la curva azul refleja el volumen de internaciones/cirugías del día de práctica, la curva verde refleja cuántas de esas cirugías ya fueron efectivamente facturadas (`fe_factur`), y la línea naranja punteada indica las pendientes por facturar/cobrar.
    * **Interactividad y Drill-down Completo**:
        - Habilitación de clic en cualquier punto del gráfico temporal diario o en las barras de estado para abrir el modal emergente con el desglose individual de cada cirugía (paciente, DNI, NUC, médico, cobertura, fecha factura, fecha AOTER).

## v3.12.2 (2026-09-22)
- **Ficha Quirúrgica (`SurgeryForm.tsx`)**:
    * **Finalización Automática de Cirugías**:
        - Al registrar o modificar la hora de fin de cirugía y presionar "Guardar Ficha", el estado de la cirugía pasa automáticamente a `completed` para agilizar el circuito sin requerir actualización manual en Monitor o Kanban.

## v3.12.1 (2026-09-16)
- **Control Global de Consumo de Stock por Cirugías (`SurgeryForm.tsx`, `StockPage.tsx`)**:
    * Switch maestro de stock para activar o pausar débitos automáticos por cirugías.
- **Módulo de Liquidación Técnica y Gestión Quirúrgica (`TecnicoPanel.tsx`, `types.ts`, `reglas_de_negocio.md`)**:
    * **Desglose Multi-Práctica con Selección Individual de Nomenclador**:
        - Soporte integral para cirugías que incluyen múltiples prácticas simultáneas: ahora el sistema parsea y desglosa cada código/práctica individualmente.
        - Capacidad para que la administración o supervisión tilde/destilde de manera precisa qué prácticas corresponden liquidar a los instrumentadores/técnicos (`tecnico_selected_practices` persistido en configuración global).
        - Desglose detallado tanto en la tabla principal como en el comprobante y resumen imprimible.
    * **Nueva Columna "Horario" en Tabla de Liquidación y Comprobante Imprimible**:
        - Se incorporó la columna dedicada **"Horario"** (`HH:mm – HH:mm`) antes de la duración computable, aportando total trazabilidad sobre las horas reales de inicio y finalización registradas en quirófano.
        - Facilita la auditoría visual y explica transparentemente las extensiones de jornada horaria hacia el turno tarde.

## v3.11.1 (2026-09-15)
- **Corrección en Ficha Técnica Quirúrgica (`SurgeryForm.tsx`, `reglas_de_negocio.md`)**:
    * **Persistencia y Sincronización de Horarios Reales de Cirugía**:
        - Se corrigió el problema por el cual al modificar la **Hora de Fin de Cirugía (H.F.)** o de **Inicio (H.C.)** en la ficha técnica, al reabrir la ficha se restablecía el horario previo.
        - **Guardado Atómico Dual**: Ahora `handleSave` actualiza de manera simultánea `surgery_forms` (`cirugia_fin`, `cirugia_inicio`) y `surgeries` (`actual_end_time`, `actual_start_time`).
        - **Prioridad de Carga en `fetchExistingForm`**: Los horarios cargados en la ficha técnica se definieron como fuente de verdad prioritaria sobre cualquier dato estancado en la tabla de cirugías o la prop en memoria.

## v3.11.0 (2026-09-14)
- **Nuevo Módulo de Gestión de Consultorios, Calendario Dinámico y Feriados (`ConsultingRoomsPage.tsx`, `types.ts`, `Sidebar.tsx`)**:
    * **Migración y Desacoplamiento de Excel a Supabase (`quirofano`)**:
        - Se migraron los datos del archivo `HORARIOS CONSULTORIOS.xlsx` de Gerencia a las nuevas tablas `quirofano.consulting_rooms`, `quirofano.consulting_professionals` y `quirofano.consulting_room_schedules`.
        - Compactación inteligente de 1.898 filas de slots de 30 minutos a 84 bloques continuos consolidados con RLS e integridad referencial.
    * **Feriados Nacionales y Asuetos de Sanidad (`quirofano.calendar_holidays`)**:
        - Base de datos con los feriados nacionales oficiales de Argentina y fechas críticas de sanidad (ej. *21 de Septiembre - Día de la Sanidad ATSA*, *Día del Médico*), con indicador de afectación directa a consultorios externos.
    * **Calendario Dinámico con Novedades y Excepciones (`quirofano.consulting_calendar_exceptions`)**:
        - Proyección inteligente: para cualquier fecha real del año se toma la plantilla semanal estándar y se le superponen las novedades registradas:
            * 🏖️ **Vacaciones y Licencias**: Bloque tachado con aviso visual de ausencia.
            * 🔄 **Reemplazos / Médicos Suplentes**: Cobertura del consultorio indicando el profesional suplente y a quién reemplaza.
            * ⏰ **Atenciones Extraordinarias / Horarios Especiales**.
            * 🚫 **Bloqueo de Consultorio**: Muestra inhabilitación física de la sala por obras o mantenimiento.
        - Modos de navegación: **Vista Diaria** con timeline continuo y **Vista Mensual** (grilla de 30/31 días con marcadores de feriados y badges de novedades).
    * **Visualización de Bloques Continuos**:
        - En la grilla semanal y diaria, las franjas horarias extendidas (ej. 08:30 a 12:30) se representan como un único bloque continuo proporcional a la duración real, con colores distintivos por profesional.
    * **Dashboard Financiero Ejecutivo y Tarifas (Exclusivo SuperAdmin y Dirección)**:
        - Pestaña confidencial **"Tarifas y Finanzas"** con acceso restringido a `SuperAdmin` y `Direccion`.
        - Configuración de **Tarifa Base por Hora** por consultorio físico (`hourly_rate`).
        - Configuración de **Tarifa Especial Pactada** por profesional (`custom_hourly_rate`), con prioridad automática sobre la tarifa del consultorio.
        - KPIs en tiempo real: Facturación Mensual Estimada, Facturación Semanal Efectiva, Capacidad Máxima al 100% y Eficiencia de Facturación.
        - Desglose tabular por consultorio (horas ocupadas, equipamiento, tarifa/h, ingresos semanales y mensuales) y por profesional (alquileres generados y horas asignadas).
    * **Buscador Inteligente de Turnos Libres, Paquetes Combinados y Reserva Inmediata**:
        - Modal de consulta rápida: permite ingresar día de la semana (ej. Lunes) y franja horaria requerida (ej. 14:00 a 18:00).
        - **Criterios Operativos Avanzados**:
            * Equipamiento / accesorios médicos requeridos con filtrado multi-tag en tiempo real.
            * Exclusión rápida de consultorios específicos con 1 clic (toggles tachados).
            * Duración mínima continua por tramo/consultorio en paquetes combinados (30m, 1h, 1.5h, 2h).
            * Filtro por sector y profesional a asignar.
        - **Detección de Paquetes Combinados y Consultorios Individuales**:
            * Sugiere consultorios 100% libres o paquetes combinados continuos para cubrir la franja completa rotando de consultorio sin solapamiento.
        - **Doble Modalidad de Reserva con 1 Clic**:
            * **Fijo Semanal (Para Siempre)**: Preconfigura la asignación en la plantilla semanal estándar (`consulting_room_schedules`).
            * **Fecha Puntual**: Preconfigura la novedad en el calendario (`consulting_calendar_exceptions`) con tipo *Horario Especial / Atención Extraordinaria* para el día exacto seleccionado.
    * **Arrastre Interactivo de Turnos (Drag and Drop 2D y Multi-Día)**:
        - Mover bloques libremente hacia arriba o hacia abajo para adelantar o retrasar el inicio de la atención manteniendo su duración intacta.
        - Mover horizontalmente entre diferentes consultorios con validación automática anti-solapamiento.
        - Arrastrar directamente sobre las pestañas de días de la semana (**Lunes, Martes, Miércoles, Jueves, Viernes**) para trasladar el turno a otro día de atención.
        - Zonas de soltado (drop zones) con feedback interactivo, preview y persistencia en Supabase.

## v3.10.132 (2026-09-11)
- **Corrección Crítica de Permisos y Menú para "Administrativo ART" (`permissions.ts`, `useRolePermissions.ts`, `Sidebar.tsx`)**:
    * **Sincronización en Base de Datos**: Se persistieron los permisos completos del nuevo rol en la clave `role_permissions` de la tabla `quirofano.admin_settings` en Supabase.
    * **Fallback y Fusión Inteligente en Frontend**:
        - `checkAccess`: Incorpora fallback automático a `LEGACY_PERMISSIONS` cuando la base de datos o el caché no contengan aún la clave del rol consultado, impidiendo pantallas en blanco o desaparición de opciones del sidebar.
        - `Sidebar.tsx` y `useRolePermissions.ts`: Ahora fusionan siempre los permisos cacheados/descargados de la base de datos con `LEGACY_PERMISSIONS`, garantizando que cualquier rol nuevo tenga visibilidad inmediata de todos sus módulos autorizados sin depender de refrescos forzados de caché.

## v3.10.131 (2026-09-11)
- **Nuevo Rol Híbrido "Administrativo ART" (`types.ts`, `permissions.ts`, `AdminDashboard.tsx`, `SurgeryDetail.tsx`, `Settings.tsx`)**:
    * **Creación del Rol y Permisos Base**:
        - Se dio de alta el tipo `'Administrativo ART'` en el modelo de roles de la aplicación con permisos administrativos completos por defecto.
    * **Capacidades Híbridas y Alcance**:
        - **Visión General**: A diferencia del rol puro de `Oficina ART`, tiene visión completa de todas las cirugías del sanatorio (como `Administrativo`), sin restricciones de cobertura en calendario, listados o estadísticas.
        - **Tablero de Control ART**: Acceso directo al Tablero Administrativo / ART con visibilidad y control sobre las columnas de *Pedido de autorización ART*, *Paciente Notificado*, *Disponibilidad de Paciente* y *Confirmación de Turno*.
        - **Gestión Quirúrgica y Logística**: Habilitado para suspender o cancelar cirugías y editar el motivo de suspensión en la ficha quirúrgica.
        - **Validación de Admisión ART**: Habilitado para validar internación / admisión en cirugías de ART que cumplan con requisitos pre-quirúrgicos y consentimientos.
    * **Gestión Visual en Configuración**:
        - Selector de rol en creación/edición de usuarios (`UserModal.tsx`), matriz de permisos y nuevo badge verde esmeralda distintivo en la lista de usuarios.

## v3.10.130 (2026-09-11)
- **Gestión de Técnicos e Instrumentadores (`TecnicoPanel.tsx`, `reglas_de_negocio.md`)**:
    * **Vigencia Estricta desde Septiembre 2026 para Extensión a Turno Tarde**:
        - La regla de extensión de cirugías al turno tarde (corte a las 15:00 hs L-J / 14:00 hs Vie + tolerancia) y su cálculo de tiempo computable post-tolerancia aplican **exclusivamente a cirugías con fecha a partir del 1 de septiembre de 2026 (`date >= '2026-09-01'`)**.
        - Las liquidaciones de períodos históricos previos (agosto 2026 y anteriores) mantienen íntegramente sus cálculos originales cerrados sin sufrir alteraciones ni asignaciones retroactivas no previstas.

## v3.10.129 (2026-09-11)
- **Gestión de Técnicos e Instrumentadores (`TecnicoPanel.tsx`, `reglas_de_negocio.md`)**:
    * **Cómputo de Tiempo Excedente a Turno Tarde Post-Tolerancia**:
        - Para cirugías iniciadas en la mañana que se extienden al turno tarde superando el corte + tolerancia (`> 15:15 hs` L-J / `> 14:15 hs` Vie), el tiempo de cirugía computable para los instrumentistas de turno tarde se liquida **estrictamente a partir de la hora de corte + tolerancia** (15:15 hs / 14:15 hs) hasta el horario de finalización efectivo (`actual_end_time`).
        - Ya no se asigna la duración completa transcurrida durante la mañana, abonando exclusivamente los minutos reales excedentes trabajados por el turno tarde (con el bloque correspondiente de redondeo).
        - Se mantiene el 50% de la tarifa fija por código de nomenclador para cada instrumentador del turno tarde.
    * **Desglose Visual en Tabla y Reporte Formal A4**:
        - La columna de duración refleja tanto los minutos computables post-tolerancia como la duración total quirúrgica de la intervención: `[min computables] / [min redondeados]` y `(Ext. Xm de Ym tot.)`.
        - El reporte formal imprimible en A4 / PDF también incorpora este desglose transparente para auditoría de pagos.
    * **Aclaración en Interfaz de Valores Globales**:
        - Se actualizó el texto descriptivo del campo "Tolerancia Extensión Turno Tarde" para clarificar la regla de cálculo exacta.

## v3.10.128 (2026-09-09)
- **Solución Definitiva de Impresión en Informe de Liquidación de Técnicos (`TecnicoPanel.tsx`, `index.css`)**:
    * **Proyección Directa vía React Portal (`createPortal`)**:
        - Se solucionó el problema por el cual el reporte se generaba en blanco en las vistas de impresión / guardado PDF de Chromium y Electron.
        - Se eliminó el uso de `visibility: hidden !important` en cascada (que colapsaba las alturas dentro de contenedores `#root` anidados).
        - El informe ahora se proyecta directamente a `document.body` mediante `createPortal(<div id="tecnico-print-portal">...</div>, document.body)`.
        - En `@media print`, `#root` se oculta al 100% (`display: none !important`), dejando exclusivamente el documento formal con márgenes A4, membrete institucional, tablas detalladas, subtotales y bloque de firmas digitales intactos.
    * **Diálogo de Impresión y Exportación PDF Nativo**:
        - Invocación directa a `window.print()`, evitando conflictos con parámetros de impresoras térmicas de pulseras (`pageRanges`).

## v3.10.127 (2026-09-09)
- **Impresión Limpia y Aislada del Informe de Liquidación (`TecnicoPanel.tsx`, `index.css`)**:
    * **Aislamiento Total del Documento Formal A4 / PDF**:
        - Se corrigió el comportamiento de impresión: al hacer clic en *"Imprimir / Guardar PDF"* o presionar `Ctrl + P`, ya no se imprime una captura de la interfaz web (sidebar, barras de navegación, botones, fondos oscuros ni modal), sino pura y exclusivamente el **informe formal de liquidación con membrete institucional ITEO**.
        - Reglas CSS estrictas `@page { size: A4 portrait; margin: 10mm; }` y aislamiento con visibilidad exclusiva en `#tecnico-printable-report`, garantizando paginado limpio de tablas, saltos de página naturales y tipografía nítida para entrega administrativa o exportación directa a PDF.
    * **Integración Nativa Multiplataforma**:
        - Conexión del botón con el puente de impresión nativo de Electron y fallback a `window.print()` en navegador web estándar.

## v3.10.126 (2026-09-09)
- **Gestión de Técnicos e Instrumentadores (`TecnicoPanel.tsx`)**:
    * **Cómputo Automático por Extensión a Turno Tarde**:
        - Las cirugías iniciadas en el turno mañana que continúan y cuyo horario de finalización (`actual_end_time`) supera por más de 15 minutos la hora de corte (`> 15:15 hs` de lunes a jueves, o `> 14:15 hs` los viernes) se computan de forma automática al grupo de técnicos de turno tarde (50% Técnico Fijo y 50% Técnico de Guardia con fichaje de ingreso registrado).
        - Exclusión estricta de cirugías nocturnas: la regla solo aplica si la cirugía no inició después de las 19:00 hs (evitando superposiciones con guardia nocturna pura).
        - En la tabla de liquidación y en el resumen de conformidad, la nota identifica explícitamente estas cirugías como `"50% Turno Tarde (Extensión)"`.
    * **Tolerancia de Extensión Configurable en Valores Globales**:
        - Nuevo campo interactivo en *Tarifas y Ajustes* → *Valores Globales*: **"Tolerancia Extensión Turno Tarde"** (en minutos).
        - Valor por defecto de 15 minutos, persistido dinámicamente en Supabase (`rate_type: 'overtime_tolerance'`).
        - Incluye auditoría completa en `audit_logs` y badge de última modificación con autor y fecha.

## v3.10.125 (2026-09-09)
- **Gestión de Técnicos e Instrumentadores (`TecnicoPanel.tsx`)**:
    * **Historial de Tarifas con Selector de Vigencia Mensual**:
        - Soporte para vigencias cronológicas (`effective_from: 'YYYY-MM'`) en tarifas de hora de cirugía y día de guardia.
        - Selector de mes y año ("Aplica Desde Mes...") para definir a partir de qué período rige un nuevo valor.
        - Tabla visual de historial cronológico ("Desde MM/AAAA hasta MM/AAAA | En adelante (Vigente)"), autor y fecha de modificación.
        - Las liquidaciones mensuales aplican retroactiva y automáticamente la tarifa vigente que regía en el período liquidado.
    * **Optimización de Inputs Numéricos**:
        - Corrección del bloqueo/sobreescritura al tipear ceros o borrar en los campos de tarifas.
    * **Actualización Diferencial de Fechas de Edición**:
        - Al guardar valores globales, se auditan y actualizan únicamente los campos que sufrieron cambios reales, preservando intactos el autor y fecha previa de los campos que no fueron modificados.
        - La información de última edición de hora y guardia refleja la vigencia del período seleccionado.

## v3.10.124 (2026-09-08)
- **Gestión de Técnicos e Instrumentadores (`TecnicoPanel.tsx`)**:
    * **Autor visible en Última Edición de Valores Globales**:
        - En la sección "Tarifas y Ajustes" → "Valores Globales" (Valor hora cirugía, Valor día guardia, IP Pública WiFi y Correo notificación), el campo "Última edición" muestra ahora siempre el nombre del responsable con un badge visual destacado en índigo: `Última edición: DD/MM/AAAA HH:mm hs por [Nombre]`.
        - El helper `formatLastUpdated` tiene fallback garantizado a `"Administración"` si el campo `updated_by_name` está vacío en la base de datos.
        - Se corrigió retroactivamente en la base de datos Supabase (`quirofano.tecnico_rates`) el campo `updated_by_name` de los 4 registros globales históricos que tenían `NULL`, asignándoles `"Ignacio Valente"`.

## v3.10.123 (2026-09-08)
- **Gestión de Técnicos e Instrumentadores (`TecnicoPanel.tsx`)**:
    * **Invalidación Inteligente y Re-conformidad Obligatoria**:
        - Detección automática de discrepancias entre el cálculo de liquidación en tiempo real y lo firmado por el profesional (`consentStatusInfo`).
        - Si luego de otorgar la conformidad cambian cirugías, guardias, horas de asistencia o el total a liquidar, el badge verde de "Conformidad Brindada" se invalida automáticamente.
        - Se presenta una alerta visual destacada en color ámbar informando que la liquidación fue modificada y el monto de la diferencia respecto a lo firmado.
        - Se reactiva el botón "Firmar Nueva Conformidad", el cual registra la nueva firma con fecha/hora actualizada y asienta el historial en `audit_logs`.
    * **Resumen Formal Imprimible con Membrete Oficial ITEO**:
        - Botón accesible para técnicos y administradores: **"Imprimir Resumen"** / **"Resumen Detallado"**.
        - Vista previa y modo de impresión profesional optimizado para A4 y exportación a PDF.
        - Incluye logotipo institucional de ITEO (`/logo-iteo-azul.png`), datos del profesional y período, tabla detallada de cirugías computadas (fechas, pacientes, códigos, duraciones, honorarios), desglose de guardias y horas de asistencia, total consolidado destacado y constancia fehaciente de conformidad digital.
    * **Notificación por Correo a Ambas Partes**:
        - Al brindar conformidad o re-firmar, el sistema genera y despacha automáticamente un correo con el desglose exhaustivo tanto al correo institucional de ITEO configurado en Tarifas (`notification_email`) como al correo personal del instrumentador (`email_notifications`).

## v3.10.122 (2026-09-06)
- **Aceleración Global y Caché Instantáneo (0 ms) en Todas las Secciones Restantes del Panel**:
    * **Dashboard Principal (`Dashboard.tsx`)**:
        - Implementación de caché a nivel de módulo (`dashboardCache`) con clave por rol de usuario.
        - Inicialización síncrona del estado local: la pantalla abre instantáneamente sin pantalla en blanco ni spinners al cambiar de pestaña.
        - Revalidación en segundo plano (*stale-while-revalidate*) preservando tiempo real.
    * **Kanban Quirúrgico (`Kanban.tsx`)**:
        - Caché a nivel módulo (`kanbanCache`) indexado por rol de usuario. Carga visual inmediata de las columnas Kanban de preparación y programación.
    * **Tablero de Coordinación y ART (`AdminDashboard.tsx`)**:
        - Caché a nivel módulo (`adminDashboardCache`) para estadísticas, alertas y seguimiento de ART.
        - Paralelización concurrente con `Promise.all` de coberturas ART y cirugías, eliminando ejecuciones redundantes.
    * **Facturación e Internaciones (`Billing.tsx`)**:
        - Cachés dedicados en memoria (`billingPlanillaCache`, `billingAdmissionsCache`).
        - Paralelización con `Promise.all` para descarga concurrente de admisiones y cirugías en la generación de planillas.
    * **Panel Médico y Residencia (`DoctorPanel.tsx`)**:
        - Caché a nivel módulo (`doctorPanelCache`) que retiene admisiones, cirugías futuras, historial y catálogo farmacológico.
        - Paralelización simultánea de admisiones hospitalarias, cirugías asignadas y catálogo de medicamentos con `Promise.all`.
    * **Auditoría del Sistema (`Audit.tsx`)**:
        - Caché de primera página (`auditFirstPageCache`) para acceso inmediato al historial de cambios.
        - Paralelización concurrente de resolución de detalles de cirugías y pacientes mediante `Promise.all`.
    * **Preservación Estricta**:
        - Ninguna regla de negocio, filtros o estética alterada.
        - Intocabilidad total de etiquetas/pulseras térmicas (`PatientPrintLabel.tsx`).

## v3.10.121 (2026-09-06)
- **Optimización Integral de Rendimiento y Carga en Listado General de Cirugías (`SurgeryList.tsx`)**:
    * **Persistencia de Caché a Nivel Módulo**: Se corrigió la ubicación de `surgeryListCache`, moviéndola al nivel raíz de módulo para que persista entre montajes de componentes. La navegación de vuelta al listado desde los detalles o desde cualquier otra sección es inmediata (0 ms).
    * **Paginación Dinámica en Cliente (`useMemo`)**:
        - Se segmentó el renderizado a 25 cirugías por página por defecto (con opciones de 15, 25, 50 y 100), reduciendo miles de nodos del DOM y eliminando por completo el retardo de render inicial (de >1.5s a <16ms).
        - Se preservaron al 100% las búsquedas de texto y los filtros multi-criterio (estado, coberturas ART/prepaga/particular, ortopedias, duplicados NUC) operando sobre todo el universo de datos en memoria.
        - Se activaron los controles interactivos de paginación (`Página X de Y`, botones previo/siguiente y selector de tamaño de página).
    * **Preservación Estricta**: No se alteró ninguna regla de negocio, cálculo de estados ni estética de pulseras de paciente.

## v3.10.120 (2026-09-06)
- **Optimización y Aceleración Masiva de Carga en Módulos Clave**:
    * **Tablero de Resultados (`ResultsDashboard.tsx`)**:
        - Paralelización concurrente con `Promise.all` de quirófanos, cirugías e internaciones.
        - Implementación de caché en memoria a nivel módulo (`resultsDashboardCache`) con navegación instantánea (0 ms) y revalidación en segundo plano.
    * **Monitor de Quirófanos (`Monitor.tsx`)**:
        - Carga diferida (*Lazy Loading* con `React.lazy` + `Suspense`) de `SurgeryForm` para reducir drásticamente el bundle inicial.
        - Caché en memoria (`monitorCache`) para respuesta inmediata al acceder a la pantalla sin re-esperar la red.
        - Paralelización con `Promise.all` en `fetchMonitorData` y selección limpia de columnas de quirófanos.
    * **Mapa de Internación (`HospitalizationMap.tsx`)**:
        - Paralelización concurrente (`Promise.all`) de habitaciones, camas (con admisiones y cirugías), estadísticas de ocupación, catálogo de medicamentos, planes activos y médicos cirujanos.
        - Caché en memoria (`hospitalizationCache`) de 20s para alternar entre camas y salas a 0 ms.
    * **Listado de Cirugías (`SurgeryList.tsx`)**:
        - Ejecución concurrente del mapeo de coberturas y cirugías.
        - Caché en memoria contextual por rol de usuario (`surgeryListCache`) para retorno instantáneo al salir de detalles de cirugías.
    * **Preservación Estricta**: Cero alteraciones de lógica funcional, reglas de negocio o estética visual (incluidas pulseras de paciente).

## v3.10.119 (2026-09-06)
- **Optimización y Aceleración de Carga en Sección Guardias de Residentes (`/resident-shifts`)**:
    * **Consultas Paralelas en Supabase (`Promise.all`)**: Se unificaron las consultas de usuarios residentes/médicos, guardias del mes, licencias/vacaciones y configuraciones de guardia de quirófano en un solo bloque concurrente, eliminando el bloqueo en cascada y reduciendo los tiempos de carga a más de la mitad.
    * **Caché en Memoria Mensual (`residentShiftsCache`)**: Al alternar entre meses ya visitados o pestañas internas (Calendario, Licencias, Dashboard, Mis Guardias), la respuesta es instantánea (0 ms) con política de refresco silencioso si la caché tiene más de 30 segundos.
    * **Indexación $O(1)$ por Fecha**: Pre-cálculo memorizado de las barras de guardias y asignaciones por fecha (`visualBarsByDate` y `vacationsByDate`), eliminando filtros repetitivos de arrays en el render de las celdas del mes.

## v3.10.118 (2026-09-06)
- **Corrección en Proyección de Columnas de Quirófanos (`operating_rooms`)**:
    * **Solución a Error 400 (`column operating_rooms.color does not exist`)**: Subsanado el fallo en la consulta SQL de `fetchInitialData` que solicitaba las columnas inexistentes `color` y `end_time` en la tabla `operating_rooms`, restableciendo la carga normal e inmediata de la grilla de quirófanos y cirugías del calendario.

## v3.10.117 (2026-09-06)
- **Optimización y Aceleración de Carga en Sección Calendario (`/calendar`)**:
    * **Carga Diferida (Lazy Loading) de `SurgeryForm`**: Se desacopló la importación estática del modal de cirugía (~1.5 MB de JavaScript y dependencias pesadas de exportación), difiriendo su descarga hasta que el usuario realmente interactúe para crear o editar una cirugía. Esto aligera en más de un 60% la carga inicial de la página.
    * **Consultas Paralelas en Supabase (`Promise.all`)**: Se eliminó el encadenamiento secuencial de 5 consultas (`operating_rooms`, `surgeries`, `system_alerts`, `coverages`, `hospital_admissions`). Ahora se ejecutan en paralelo reduciendo la latencia de red de ~2.460 ms a ~1.190 ms (>51% de mejora).
    * **Proyección de Columnas Seleccionadas**: En lugar de consultar `select('*')` sobre la tabla de cirugías (que traía campos pesados innecesarios para la vista de calendario), se solicitan únicamente las columnas esenciales requeridas para renderizar los eventos, reduciendo el payload de datos transferidos a más de la mitad.
    * **Caché en Memoria por Mes (`calendarCache`)**: Los datos del mes ya consultados se almacenan temporalmente en caché en memoria. Al alternar entre meses ya visitados o alternar entre vistas mes/semana/día, la carga es instantánea (0 ms) sin reconsultar la base de datos a menos que pasen 30 segundos o se presione "Actualizar".
    * **Caché Anual de Feriados**: Se indexaron los feriados de ArgentinaDatos por año en memoria evitando solicitudes HTTP externas redundantes en cada interacción.
    * **Indexación de Eventos por Fecha $O(1)$**: Se reemplazó el filtrado repetitivo de arrays (`events.filter(...)` y `cancelledSurgeries.filter(...)`) ejecutado individualmente en cada celda del mes por mapas precalculados indexados por fecha `YYYY-MM-DD`, acelerando el renderizado de la grilla.

## v3.10.116 (2026-09-01)
- **Corrección en Autocompletado y Colapso de Procedimientos Quirúrgicos**:
    * **Colapso Inmediato tras Selección**: Subsanado el comportamiento donde el menú flotante de sugerencias de nomenclador quedaba abierto permanentemente tras seleccionar una práctica o vaciar el campo de texto.
    * **Detección de Clic Fuera (Click Outside) y Escape**: Agregado listener de eventos para cerrar el desplegable al hacer clic fuera del campo de búsqueda o al presionar la tecla `Escape`.
    * **Apertura Bajo Demanda**: El menú de sugerencias solo se despliega cuando el usuario introduce activamente 2 o más caracteres en el buscador de procedimientos.

## v3.10.115 (2026-09-01)
- **Búsqueda Dinámica y Combinada de Nomenclador por Cobertura**:
    * **Lógica Inteligente de Nomenclador por Cobertura**: Al seleccionar la cobertura **OSER** en una cirugía, el sistema filtra y busca exclusivamente en el nomenclador **OSER**. Para cualquier otra cobertura (o sin cobertura especificada), el sistema habilita y busca simultáneamente en **AOTER y NN (Nomenclador Nacional)**.
    * **Buscador y Selector Modal Mejorado**: En [NomencladorSelectorModal.tsx](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/components/NomencladorSelectorModal.tsx), se añadieron pestañas de subfiltrado rápido (*Todos [AOTER + NN]*, *Solo AOTER*, *Solo NN*) e insignias visuales por cada código de práctica para identificar inmediatamente a qué nomenclador pertenece cada procedimiento.
    * **Autocompletado con Distintivos**: El menú desplegable de procedimientos en [ClinicalDetailsSection.tsx](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/components/surgery-detail/ClinicalDetailsSection.tsx) ahora incluye badges identificatorios de color para `AOTER`, `NN` y `OSER`.

## v3.10.114 (2026-09-01)
- **Categoría NN (Nomenclador Nacional) y Normalización de Práctica 12.03.05**:
    * **Nueva Categoría NN en Sistema**: Incorporado soporte nativo para la categoría **NN (Nomenclador Nacional)** junto a **AOTER** y **OSER** en toda la plataforma (Catálogo de Nomencladores, Coberturas/Prestadores, Ficha Quirúrgica y selector modal).
    * **Normalización de Fractura de Tabique Nasal**: La práctica `12.03.05` : `Fractura de Tabique Nasal` fue asignada exclusivamente a la categoría `NN`, removiendo duplicados sin puntos y referencias cruzadas en AOTER/OSER.
    * **Filtros y Métricas por Nomenclador**: Añadida la tarjeta estadística y pastilla de filtrado rápido para `NN (Nacional)` en [NomencladorTab.tsx](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/components/settings/NomencladorTab.tsx).
    * **Soporte en Coberturas y Altas**: Opciones añadidas en [CoverageModal.tsx](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/components/settings/modals/CoverageModal.tsx) y [NomencladorModal.tsx](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/components/settings/modals/NomencladorModal.tsx) para crear prácticas o asociar coberturas directamente al Nomenclador Nacional.

## v3.10.113 (2026-09-01)
- **Gestión de Nomencladores (AOTER y OSER) y Nueva Práctica**:
    * **Nueva Práctica Quirúrgica**: Registrada la práctica `120305` : `Fractura de Tabique Nasal` (y variante `12.03.05`) tanto en `quirofano.nomenclador_items` de Supabase como en `src/data/nomenclador_mapping.json` para disponibilidad inmediata en agendamiento, buscadores y reportes.
    * **Nueva Sección de Nomencladores en Configuración**: Creada la pestaña y panel de administración integral ([NomencladorTab.tsx](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/components/settings/NomencladorTab.tsx)) dentro de Configuración para consultar, dar de alta, buscar, editar, habilitar/inhabilitar y eliminar prácticas de los nomencladores **AOTER** y **OSER**.
    * **Restricción Exclusiva a SuperAdmin**: El acceso a la creación, edición, cambio de estado y eliminación de prácticas quedó blindado exclusivamente para usuarios con rol **`SuperAdmin`** tanto en la interfaz (UI bloqueada / modo lectura para otros roles) como en validaciones de frontend ([useSettings.ts](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/components/settings/hooks/useSettings.ts)) y base de datos.
    * **Políticas RLS en Base de Datos**: Habilitada la política de seguridad `Escritura exclusiva SuperAdmin nomenclador_items` en `quirofano.nomenclador_items` para restringir cualquier mutación estrictamente a cuentas con rol `SuperAdmin`.

## v3.10.112 (2026-08-26)
- **Calendario Quirúrgico (Optimizaciones y Correcciones en Vista Diaria)**:
    * **Prioridad y Selección por Defecto de Quirófano 1**: Al acceder a la vista diaria del calendario, el sistema selecciona y despliega automáticamente las cirugías de **Quirófano 1 (General)** en lugar de Ambulatoria. Las pestañas de quirófanos se ordenan priorizando Quirófano 1 y quirófanos centrales, ubicando Ambulatoria al final.
    * **Corrección de Colisión y Superposición en Tarjetas Simultáneas**: Subsanado el cálculo de solapamiento de columnas en `DayView` ([Calendar.tsx](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/pages/Calendar.tsx)), asegurando que cirugías con finalización anterior o simultánea no se superpongan en la misma columna y se desplieguen limpiamente en paralelo con separación de margen.
    * **Blindaje de Controles de Reordenamiento**: Se ocultaron las flechas de reordenar en cirugías con estado *Realizada* o *Suspendida*, se añadió diálogo de confirmación antes de desplazar la secuencia horaria para evitar clics accidentales, se deshabilitaron los extremos y se acotó la altura de los botones a un tamaño proporcionado.
    * **Contexto en "+ Agendar"**: Al hacer clic en un horario vacío de la grilla diaria, el modal de agendamiento preselecciona automáticamente el quirófano que se está visualizando activamente.
    * **Línea de Hora Actual y Grilla Dinámica**: Incorporada la línea indicadora de tiempo actual en tiempo real para el día de hoy y cálculo dinámico de horas para evitar desbordes en cirugías de guardia tempranas (< 07:00) o nocturnas (> 19:00).

## v3.10.111 (2026-08-26)
- **Dashboard de Resultados (Reseteo de Referencia en Selector de Períodos)**:
    * **Reseteo Automático a Fecha Actual**: Al alternar entre *Esta Semana*, *Este Mes*, *Este Trimestre* o *Este Año*, el sistema restablece de inmediato la fecha de referencia a la fecha en curso (`new Date()`). Esto evita arrastrar meses históricos seleccionados en drill-downs previos del gráfico, asegurando que *"Este Trimestre"* despliegue siempre los últimos 3 meses móviles respecto a hoy (**junio, julio, agosto**).

## v3.10.110 (2026-08-26)
- **Dashboard de Resultados (Sincronización Reactiva de Efectivas Esperadas)**:
    * **Corrección de Fuente de Datos**: Corregido el cálculo reactivo de la tarjeta de Volumen Quirúrgico en [ResultsDashboard.tsx](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/pages/ResultsDashboard.tsx) para consumir directamente `card1Data.stats` y sincronizar `globalStats`, garantizando que **Efectivas Esperadas** refleje fielmente el valor de cirugías reales + programadas vigentes (restando con precisión las suspendidas, ej. 104 programadas - 9 suspendidas = 95 efectivas esperadas).

## v3.10.109 (2026-08-26)
- **Dashboard de Resultados (Métrica y Drill-Down de Cirugías Efectivas Esperadas)**:
    * **Indicador "Efectivas Esperadas"**: Incorporada una nueva métrica gerencial en la tarjeta de Volumen Quirúrgico en [ResultsDashboard.tsx](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/pages/ResultsDashboard.tsx), que computa con exactitud la suma de cirugías *Realizadas* (`completed`) + cirugías *Programadas activas en agenda* (`scheduled`), excluyendo las suspendidas y canceladas.
    * **Subtexto Aclaratorio en Tiempo Real**: Debajo del valor numérico se visualiza el desglose exacto (ej. `{X} real + {Y} agenda`).
    * **Pestaña y Filtro Exclusivo en Modal**: Al hacer clic en "Efectivas Esperadas", el modal interactivo aísla y despliega únicamente estas cirugías con banner explicativo, buscador dinámico y exportación a Excel `.xlsx`.

## v3.10.108 (2026-08-26)
- **Dashboard de Resultados (Drill-Down de Cirugías Contempladas y Diferencia)**:
    * **Valores Interactivos de Volumen y Ocupación**: En [ResultsDashboard.tsx](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/pages/ResultsDashboard.tsx), los números de *Cirugías Realizadas* y *Cirugías Programadas* (en la tarjeta de Volumen Quirúrgico y en la tarjeta KPI superior) ahora son interactivos con cursor, efectos hover y clic directo.
    * **Modal de Desglose Completo**: Al hacer clic, se abre un modal con el listado detallado de todas las cirugías contempladas en el período seleccionado, organizadas en tres pestañas: *Todas las Programadas*, *Realizadas* y *Diferencia / No Concretadas*.
    * **Identificador de Diferencia (Planificadas vs Realizadas)**: Botón y pestaña específica `Δ no realizadas` que aísla de inmediato las cirugías que no se completaron, desglosando cuántas fueron canceladas/suspendidas (con su motivo) y cuántas quedaron programadas sin finalizar en agenda.
    * **Buscador en Tiempo Real y Exportación a Excel**: Incluye filtro instantáneo por paciente, médico o procedimiento, y un botón para exportar el listado analizado directamente a archivo `.xlsx`.
- **Seguridad y Robustez (RBAC e IPC)**:
    * **Protección de Rutas Frontend con RBAC**: Componente [RoleProtectedRoute.tsx](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/components/RoleProtectedRoute.tsx) que valida permisos en tiempo de ejecución para `/settings`, `/admin`, `/billing`, `/audit` y `/alerts-history` con caché en memoria.
    * **Sanitización de Handlers IPC en Electron**: Protección contra Path Traversal en `main.cjs` para logs y respaldos locales.

## v3.10.107 (2026-08-26)
- **Módulo de Auditoría (Enriquecimiento de Tarjetas y Búsqueda)**:
    * **Identificación Completa de Paciente y Práctica**: En [Audit.tsx](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/pages/Audit.tsx), cada tarjeta de auditoría ahora resuelve y muestra en lote una insignia visual destacada con el **Nombre completo del Paciente**, **DNI** y la **Práctica Quirúrgica** asociada al evento.
    * **Exportación CSV Extendida**: La exportación de reportes CSV incluye ahora las columnas explícitas `Paciente`, `DNI` y `Practica`.

## v3.10.106 (2026-08-25)
- **Soporte Anti-Caché y Actualización Automática en iPhone / Web / PWA**:
    * **Cabeceras Anti-Caché en HTML**: Incorporados meta tags `Cache-Control: no-cache, no-store, must-revalidate`, `Pragma: no-cache` y `Expires: 0` en [index.html](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/index.html), impidiendo que Safari / iOS mantenga versiones obsoletas al abrir la app desde la pantalla de inicio.
    * **Detector Automático de Versión Web**: En [UpdateNotification.tsx](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/components/UpdateNotification.tsx), se implementó un detector en segundo plano que consulta los hashes del servidor al iniciar, periódicamente (cada 5 min) y al reanudar la app (`visibilitychange`), mostrando un banner interactivo *"¡Nueva versión disponible! [Actualizar]"*.
    * **Botones de Recarga Limpia**: Añadido botón de refresco rápido (`refresh`) en la barra superior móvil de [App.tsx](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/App.tsx) y botón *"Recargar / Actualizar App"* en el modal de perfil de [Sidebar.tsx](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/components/Sidebar.tsx) que vacía cachés locales y recarga limpiamente.

## v3.10.105 (2026-08-25)
- **Navegación Móvil en Ajustes (Panel de Control)**:
    * **Patrón Maestro-Detalle Adaptativo**: En dispositivos móviles, la pantalla de Ajustes ahora muestra un menú limpio de categorías con indicadores (`chevron_right`). Al seleccionar cualquier opción (Usuarios, Médicos, Medicamentos, Formularios, etc.), se oculta el menú lateral y se muestra la sección a pantalla completa.
    * **Barra de Retorno Superior**: Agregada una barra superior en móvil con el botón **`← Menú de Ajustes`** y el nombre de la sección activa para regresar inmediatamente al listado de opciones sin perder el estado.
    * **Vista de Escritorio Intacta**: Se mantiene el diseño de dos columnas (menú lateral a la izquierda y panel de contenido a la derecha) en pantallas de escritorio.

## v3.10.104 (2026-08-24)
- **Guardias de Residentes y Control de Categorías**:
    * **Vigencia Histórica de Niveles de Residencia**: Los ascensos o cambios de categoría (ej: de R1 a R2 en agosto) ahora se calculan exclusivamente a partir del mes de vigencia seleccionado hacia adelante, conservando intactas las metas y cumplimientos de los meses anteriores.
    * **Cálculo Dinámico en Dashboard de Guardias**: En [ResidentShifts.tsx](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/pages/ResidentShifts.tsx), el reporte mensual aplica las metas de guardias (24hs y 12hs) correspondientes a la categoría que el residente tenía en el mes consultado.
    * **Selector de Vigencia e Historial en Configuración de Usuarios**: En [UserModal.tsx](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/components/settings/modals/UserModal.tsx), se incorporó el selector de mes de vigencia y la visualización interactiva del historial cronológico de hitos de categoría.

## v3.10.103 (2026-08-24)
- **Rendimiento y Menú Lateral**:
    - **Ocultamiento de Centro de Alertas**: Removida la sección y botón de "Centro de Alertas" del menú lateral principal para optimizar la interfaz y evitar elementos en desuso.
    - **Optimización de Consultas en Red y Base de Datos**: Desactivado el polling cíclico (`fetchAlertCount` cada 60s) en el componente `Sidebar`, reduciendo significativamente la carga de consultas sobre `system_alerts` en Supabase y mejorando la fluidez del cliente.

## v3.10.102 (2026-08-20)
- **Módulo Facturación (Filtros e Impresión Formal)**:
    - **Filtro por Fecha AOTER (FE AOTER)**: Incorporado el selector de rango de fechas *Desde* y *Hasta* para filtrar sobre `fe_aoter` en la pestaña Planilla de [Billing.tsx](file:///c:/Users/ignac/OneDrive/ITEO%20-%20Personal/Desarrollos/Coordinacion%20quirofano%20-%20capital%20-%20internaciones/panel-de-cirugias%201.0/pages/Billing.tsx), con soporte reactivo y combinable con fechas de práctica y facturación.
    - **Impresión de Planilla Filtrada como Documento**: Agregado el botón *"Imprimir Listado"* en la barra de herramientas de la planilla, generando una plantilla formal con membrete institucional, resumen de filtros aplicados, fecha de emisión, totales tabulados y optimización para impresión A4/PDF (`@media print`).

## v3.10.101 (2026-08-20)
- **Panel de Técnicos (Responsividad Móvil y Web)**:
    - **Eliminación de Doble Scrollbar**: Eliminado el `overflow-y-auto` y `min-h-screen` anidado en el contenedor de `TecnicoPanel.tsx`, permitiendo un scroll natural y sin cortes a través del contenedor principal de la aplicación.
    - **Aislamiento Horizontal de Tablas**: Agregado `overflow-x-auto` con ancho mínimo controlado (`min-w-[950px]`) para que las tablas de cirugías no ensanchen ni distorsionen la vista en pantallas móviles.
    - **Tarjeta de Cierre y Liquidación Total Totalmente Adaptable**: La tarjeta inferior ahora adapta sus columnas, badges y botones al 100% en pantallas móviles y desktop sin cortar texto ni salirse del viewport.

## v3.10.100 (2026-08-20)
- **Panel de Técnicos (Rediseño de Cierre Mensual)**:
    - **Rediseño Integral de la Tarjeta de Liquidación**: Rediseñada la tarjeta inferior con estructura espaciosa en dos columnas, badge de estado, pills con el desglose parcial de cirugías, guardias y horas de asistencia, y caja destacada de Total a Liquidar.

## v3.10.99 (2026-08-20)
- **Panel de Técnicos (Diseño y Liquidación)**:
    - **Formato Monetario Argentino**: Formateo estricto a 2 decimales (`es-AR`) para el Monto Total a Liquidar y todos los subtotales, eliminando centavos fraccionarios con múltiples dígitos.
    - **Diseño del Panel de Consentimiento**: Corregido el padding superior (`pt-7`) y el espaciado del banner inferior de Liquidación Total para evitar solapamientos con la barra superior de acento. Expandido el padding inferior de la vista a `pb-36`.

## v3.10.98 (2026-08-20)
- **Liquidación de Técnicos e Instrumentadores**:
    - **Corrección de Fórmula al 50%**: Corregido el cálculo de honorarios de cirugías para turnos tarde y coparticipadas, dividiendo de forma directa el Monto QX Total (Tarifa Nomenclador + Tarifa Tiempo QX) al 50% (`totalQx / 2`) y eliminando la división previa duplicada sobre la duración.

## v3.10.97 (2026-08-20)
- **Planificación y Flujo Quirúrgico**:
    - **Filtro de Cirugías Canceladas**: Se excluyen explícitamente las cirugías canceladas (`status: 'cancelled'`) de los bloques de planificación activa (`authorizedPatients`, `readyToSchedule`, `unscheduledNew`, `materialBlockers`, `clinicalBlockers`, `otherBlockers`), evitando que figuren en "OSER sin aprobar material" o secciones de agendado pendiente.
    - **Detalle de Cirugía**: El badge superior de "Estado y Registro" ahora indica "Cancelada" en rojo claro cuando la cirugía ha sido cancelada definitivamente.

## v3.10.94 (2026-08-18)
- **Gestión de Técnicos (Tarifas y Liquidación)**:
    - **Edición Rápida en Liquidación de Cirugías**: Habilitado el modal interactivo de carga y edición directa de tarifas de práctica desde la tabla de liquidación para usuarios con rol `SuperAdmin`, `Direccion` y `Administrativo Direccion`.
    - **Trazabilidad y Auditoría de Tarifas**: Incorporado en la pestaña *Tarifas y Ajustes* el indicador en tiempo real de la última fecha/hora de edición y el usuario autor para todos los campos globales (hora, guardia, IP WiFi, correo de cierre) y para cada práctica del nomenclador, persistiendo `updated_at`, `updated_by` y `updated_by_name` en la base de datos.
    - **Experiencia de Usuario**: El botón "Cargar Precio" / "Editar" ahora abre directamente la ventana emergente con foco automático para guardar y recalcular inmediatamente los honorarios.

## v3.10.93 (2026-08-13)
- **Cirugías Ambulatorias**:
    - **Validación de Prequirúrgicos**: Se confirma y mantiene la regla de flexibilización por la cual las cirugías ambulatorias o agendadas en quirófano ambulatorio no requieren la fecha de prequirúrgicos para su carga y aprobación clínica.

## v3.10.92 (2026-08-10)
- **Gestión de Técnicos**:
    - **Validación de Ficha Técnica**: Incorporado el rastreo explícito de la instrumentadora en `surgery_forms.instrumentadora`, imputando las cirugías a su planilla mensual e indicando advertencias en ámbar cuando no pertenece al turno tarde ni a la guardia.
    - **Reglas Horarias de Guardia y Turnos**: Ajustadas las franjas horarias de días hábiles. Las cirugías iniciadas antes de las 06:00 AM o después de las 19:00 HS se asignan a la guardia nocturna. El turno mañana (06:00 a 15:00 hs) no imputa automáticamente a guardia.
    - **Catálogo de Nomenclador y Tarifas**: Pre-cargado el listado completo del nomenclador OSER/AOTER en la pestaña *Tarifas y Ajustes*, con estado `Sin Precio ($0)`, contador de casos realizados, buscador en tiempo real y selector de ordenamiento (Más frecuentes primero, menos frecuentes, código o tarifa).

## v3.10.87 (2026-08-04)
- **Control de Grabación OBS Studio**:
    - **Solución de error en Captura de Imagen**: Corregido el fallo `"Your request type is not valid"` al intentar tomar capturas de pantalla desde el panel de control remoto de OBS.
    - **Compatibilidad con Protocolo OBS WebSocket v5**: Se actualizaron las solicitudes en `ObsBackgroundController.tsx` reemplazando llamadas obsoletas por `GetCurrentProgramScene` y `GetSourceScreenshot`.
    - **Guardado Nativo**: Implementado el manejador IPC `obs:save-screenshot` en `main.cjs` para escribir la captura Base64 comprimida directamente en el disco duro local dentro de la carpeta asignada al cirujano.

## v3.10.31 (2026-07-08)
- **Sincronización OSER**:
    - **Ignorado de Historial**: Se omiten del listado de discrepancias aquellas prácticas de OSER que no existen en la App y cuyo estado es inactivo/no-autorizable (ej. "Rechazada", "Anulada", "No autorizada").
    - **Visualización de Motivos**: Se agregaron badges coloreados con íconos en el encabezado de cada tarjeta de cirugía en el modal de auditoría, indicando de forma explícita las razones (Cambio de fecha, Nueva práctica, Cambio de estado, Sin avances, Cerrada, Anulada) por las que se muestra en el listado.

## v3.10.30 (2026-07-08)
- **Monitor en Vivo (Colapso de Quirófanos Vacíos)**:
    - Se implementó el colapso visual automático en vista desktop para quirófanos sin cirugías en el día (sin cirugías finalizadas, en curso ni siguientes).
    - Los quirófanos colapsados se muestran como columnas delgadas con texto en vertical. Al hacer clic se expanden de forma manual.
    - Se agregó un botón de colapso manual (`chevron_left`) en el encabezado de los quirófanos vacíos que han sido expandidos.
    - Distribución dinámica mediante CSS Flexbox (`flex-grow`), adaptándose automáticamente al espacio disponible en pantalla.

## v3.10.29 (2026-07-07)
- **Resultados y Dashboard (Filtros por Tarjeta)**:
    - Se agregaron controles de filtro independientes para las tarjetas de Volumen, Motivos de Suspensión, Operaciones por Cirujano, Inteligencia Predictiva y Casuística.
    - Soporte para selección de periodos predefinidos (Esta Semana, Este Mes, Este Trimestre, Este Año) y Rango Personalizado.
- **Historial de Alertas (Ortopedias)**:
    - Se limitó el filtrado de alertas para el rol `Ortopedia` de modo que solo vean las correspondientes a su proveedor (`vendorId`), a menos que tengan el permiso `can_view_all_vendors`.
- **Proceso Principal de Electron (main.cjs)**:
    - Puerto de desarrollo modificado a `3005`.
    - Corrección en la impresión de pulseras en producción, utilizando `loadFile` con hash en lugar de `loadURL` con protocolo de archivo, evitando fallas de enrutamiento interno.

## v3.10.25 (2026-06-29)
- **Control de Accesos para Configuración de Guardias**:
    - **Permiso en Configuración**: Se agregó "Guardias (Calendario)" (`on_duty`) como un módulo configurable en la tabla de control de accesos (Permisos por Rol).
    - **Visibilidad Dinámica**: Se reemplazó la restricción fija al rol `SuperAdmin` en el calendario, permitiendo ahora que cualquier rol habilitado con el permiso `on_duty` pueda ver la columna lateral, el botón para configurar médicos de guardia semanal, y los indicadores diarios de guardia en el calendario mensual.

## v3.10.24 (2026-06-29)
- **Visualización de Cirugías sin Quirófano**:
    - **Nueva pestaña en Vista Diaria**: Se agregó la pestaña "Sin Quirófano" en la barra de selección de quirófanos de la vista diaria.
    - **Soporte de Filtro**: Permite visualizar y reordenar todas las cirugías que tienen fecha y hora agendada pero no cuentan con un quirófano asignado (`operating_room_id: null`), evitando que queden invisibles en la agenda diaria.

## v3.10.23 (2026-06-29)
- **Control de NUCs Duplicados**:
    - **Validación en Edición y Creación**: Se extendió la regla de validación de número de NUC para que se aplique tanto al crear una cirugía como al editar una existente.
    - **Filtrado de Historial**: El sistema ahora solo busca y bloquea si el NUC duplicado corresponde a otra cirugía **activa** (excluyendo la misma que se está editando y cirugías con estado *Completada*, *Cancelada* o *Suspendida*), permitiendo así que un paciente tenga múltiples cirugías a lo largo del tiempo pero no de forma simultánea en estado activo.

## v3.10.21 (2026-06-29)
- **Correcciones en el Calendario**:
    - **Alineación de Grilla**: Se agregó `min-w-0` a las celdas del calendario y los eventos para evitar la deformación de las columnas del grid (como el Sábado 27) provocada por contenidos con textos e íconos largos.
    - **TypeScript**: Se corrigió un error de variable no definida (`dateStr`) en la vista semanal.

## v3.10.16 (2026-06-24)
- **Corrección en Simulación de Residentes**:
    - **Visualización de Camas**: Al simular a un médico residente (especialidad "Residencia" o "Residente") desde una cuenta administradora, ahora se muestra correctamente la lista completa de pacientes en cama, en lugar de filtrar por el ID del médico.

## v3.10.15 (2026-06-24)
- **Indicaciones S.O.S y Observaciones en Medicación**:
    - **Esquema de Medicación**: Se agregó un checkbox `¿Es S.O.S (si es necesario)?` y un campo de `Observaciones` al programar un esquema de medicamentos.
    - **Guardado y Visualización**: Estos campos se guardan en la base de datos y se muestran con badges de color y recuadros de texto formateado en el panel.

## v3.10.14 (2026-06-24)
- **Filtro de "Mis Pacientes" por especialidad y rol**:
    - **Clínicos y Residentes**: Los usuarios con especialidad "Clínico" o rol "Residente" ahora visualizan a **todos** los pacientes internados (en cama) en el listado "Mis Pacientes" de su panel.
    - **Médicos de otras especialidades**: Siguen visualizando únicamente a los pacientes que ellos mismos han operado.

## v3.10.13 (2026-06-24)
- **Impresión de Firmas y Acceso a Ficha**:
    - **Firma de Cirujano Oculta en Impresión**: Al imprimir la ficha quirúrgica, se oculta el recuadro de la firma del médico cirujano y se centra el bloque del anestesista de forma automática.
    - **Acceso a Ficha de Cirugía**: Se habilitó la vista de la ficha para médicos, residentes, dirección y enfermería desde el resumen del calendario y desde la vista de detalle.
    - **Restricción de Solo Lectura**: Se garantiza que la ficha sea de solo lectura para todos los roles, exceptuando a los Técnicos y Superadmins.
    - **Polyfill de Buffer**: Se solucionó el error `Buffer is not defined` en navegadores inyectando un polyfill al inicio del index para `@react-pdf/renderer`.

## v3.10.12 (2026-06-24)
- **Modo Visor para Enfermería y Médicos**:
    - Se implementó un control de acceso estricto en la ficha de cirugía (`SurgeryDetail`).
    - Los usuarios con rol de **Enfermería** y **Médico** ahora visualizan la ficha exclusivamente en modo de solo lectura (visor), impidiendo cualquier edición de campos, subida/eliminación de documentos o confirmación de cambios.

## v3.10.8 (2026-06-23)
- **Corrección en Script de Apertura OSER (open_oser.py)**:
    - **Creación Automática de Directorios**: Se agregó la creación automática del directorio de sesión (`base_dir`) si no existe en la máquina cliente. Esto soluciona el error `Errno 2: No such file or directory` al intentar guardar el estado de sesión (`oser_session_state.json`) en computadoras que no tengan previamente creada la carpeta `ITEO_Oser_Sync` en `AppData\Local`.

## v3.10.7 (2026-06-23)
- **Corrección en Sincronización OSER**:
    - **Prioridad de Búsqueda de Pendientes**: Se reordenó la secuencia de búsqueda de contingencia (fallback) del scraper de OSER. Ahora, si una internación no se encuentra en estado "Abiertas", se busca primero en el estado "Pendientes" antes de buscar en "Cerradas". Esto evita que internaciones activas en estado pendiente (por ejemplo, con ingreso no registrado aún) sean detectadas erróneamente como "Cerradas".

## v3.10.3 (2026-06-22)
- **Gestión de Guardias de Residentes**:
    - **Carga Continua**: Ahora la asignación y eliminación de guardias de residentes se realiza localmente dentro del modal sin provocar cierres inesperados ni refrescar la pantalla completa tras cada acción.
    - **Refresco al Cerrar**: La pantalla del calendario mensual se actualiza de forma automática recién cuando se cierra el modal de asignación de guardias.

## v3.9.5 (2026-06-18)
- **Gestión Avanzada de Guardias (Instrumentadores y Anestesistas)**:
    - **Nuevos Perfiles Habilitados**: Ahora es posible designar si un **Técnico (Instrumentador)** o un **Anestesista** realiza guardias desde su panel de configuración de usuario/médico.
    - **Panel de Configuración en Calendario**: Se habilitaron menús desplegables dedicados para "Instrumentador General" y "Anestesista General" en el panel lateral de "Guardia de la Semana".
    - **Excepciones por Día**: Al igual que con los cirujanos, se pueden configurar sobreescrituras diarias individuales para instrumentadores y anestesistas.
    - **Visualización Integral**: Las vistas mensual y semanal del calendario muestran ahora las tres figuras de guardia (Médico en rosa, Instrumentador en verde y Anestesista en morado) para una rápida identificación de la cobertura del equipo quirúrgico.

## v3.9.4 (2026-06-18)
- **Correcciones en App de Escritorio (Electron) e Integración con OSER**:
    - **Solución al Bloqueo del Botón "Ver OSER"**: Se desactivó el búfer de salida de Python agregando la variable de entorno `PYTHONUNBUFFERED: '1'` al iniciar los procesos y forzando el vaciado de flujo (flush) en los prints de `open_oser.py`. Ahora, el botón "Ver OSER" se vuelve a habilitar de forma instantánea al abrir la ventana del portal OSER.
    - **Corrección en Rutas de Logos en Electron**: Se cambiaron las rutas de imágenes con barra inclinada inicial (`/logo-iteo-azul.png` y `/logo-iteo.png`) por rutas relativas en `App.tsx`, `Login.tsx`, `SurgeryForm.tsx` y `SurgeryPDF.tsx`, solucionando el error `net::ERR_FILE_NOT_FOUND` al cargar los logos bajo el protocolo local `file://` en la aplicación de escritorio.

## v3.9.3 (2026-06-17)
- **Correcciones en Facturación e Impresión**:
    - **Solución a Bloqueo de Impresión**: Se reemplazaron llamadas directas de `window.print()` por el puente de impresión IPC de Electron (`ready-to-print`), evitando que la app se tilde al imprimir en computadoras cliente.
    - **Filtro de Fecha Robustecido**: Se ajustó la comparación del rango de fechas de ingreso en la planilla de internaciones para comparar únicamente strings en formato `YYYY-MM-DD`, resolviendo discrepancias horarias y de zona horaria.
    - **Estructura del Componente**: Corregido error de sintaxis y falta de declaración del componente `Billing` que impedía la compilación de producción.

## v3.8.44 (2026-06-12)
- **Actualización de Compilación y Distribución**:
    - Se incrementó la versión a v3.8.44 en la configuración del proyecto.
    - Se generó un nuevo paquete de distribución web (`dist/`) optimizado para producción.
    - Se compiló e implementó la release ejecutable para escritorio de Windows (`release/PanelCirugias_ITEO_Setup.exe`).

## v3.8.43 (2026-06-11)
- **Corrección de Imagen de Logo en Pulseras**:
    - Se corrigió la ruta de la imagen en `PatientPrintLabel.tsx` reemplazando el nombre de archivo con espacios (`/logo iteo azul.png`) por la ruta real con guiones (`/logo-iteo-azul.png`), solucionando el error de carga del logo que causaba que se imprimiera el texto alternativo "Logo ITEO" en la pulsera.

## v3.8.42 (2026-06-11)
- **Corrección de Cabeceras/Pies de página en Impresión de Pulseras**:
    - **Ocultación Completa de Textos del OS (como "Consola de configuración" o "sistema...")**: Se implementó una doble protección agregando la propiedad heredada `marginsType: 1` a las opciones de impresión silenciosa y manual en Electron, en combinación con el formato moderno `margins: { marginType: 'none' }`.
    - **Control del Título del Documento**: Se fuerza dinámicamente `document.title = " "` en el renderizado de la pulsera (`PatientPrintLabel.tsx`). Esto asegura que, incluso si el driver de la impresora fuerza la impresión de cabeceras, el título esté vacío y no ensucie la cinta.
    - **Logs de Diagnóstico de Impresión**: Se agregaron registros de consola en el proceso principal de Electron que muestran el título y la URL exacta del remitente al recibir el evento de impresión (`ready-to-print`), facilitando futuras auditorías.

## v3.8.41 (2026-06-11)
- **Limitación de Páginas por Defecto**:
    - Se configuró la opción `pageRanges: [{ from: 0, to: 0 }]` en la llamada de impresión de Electron.
    - Esto hace que el cuadro de diálogo de Windows preseleccione de forma predeterminada imprimir solo la primera página (Página 1), evitando impresiones accidentales de páginas en blanco.

## v3.8.40 (2026-06-11)
- **Configuración de Impresora de Pulseras Térmicas**:
    - **Pestaña de Selección de Impresora**: Se añadió una nueva pestaña llamada "Impresoras" en la sección de Configuración (visible únicamente en la versión Desktop/Electron) que lee las impresoras instaladas en el sistema.
    - **Impresión Silenciosa Directa**: Al elegir una impresora de la lista, la aplicación enviará el trabajo de impresión en segundo plano directamente a ese dispositivo sin abrir cuadros de diálogo intermedios.
    - **Optimización de Formato y Remoción de Basura**: Se fuerza el modo sin márgenes (`marginType: 'none'`), lo que desactiva de raíz la impresión de cabeceras y pies de página (como "Consola de configuración" o la URL del archivo local) que distorsionaban el formato de la pulsera.
    - **Modo Manual**: Si no se selecciona ninguna impresora preferida, se utiliza el diálogo clásico de Windows como respaldo.

## v3.8.34 (2026-06-08)
- **Gestión de Matrículas para Médicos y Residentes**:
    - **Registro de Matrícula**: Se añadió el campo "Número de Matrícula" en el formulario de creación y edición de usuarios, disponible exclusivamente para los roles de **Médico** y **Residente**.
    - **Base de Datos**: Se incorporó el campo `license_number` a la tabla de usuarios en la base de datos de Supabase.
    - **Visualización**: Se muestra el indicador `M.N. [matrícula]` debajo del correo electrónico de los usuarios en la vista de lista (tanto para escritorio como para móviles).

## v3.8.24 (2026-06-04)
- **Sincronización de Anulaciones OSER**:
    - **Diferenciación de Cirugías Anuladas**: El sincronizador ahora detecta si una cirugía cerrada en OSER fue debido a una anulación. Al sincronizar, actualiza el estado local a "CANCELADA" (`status = 'cancelled'`) y el de OSER a "ANULADA", en lugar de marcarse erróneamente como "REALIZADA / COMPLETADA".
    - **Mejoras Visuales**: Añadidos badges (`ANULADA EN OSER` en rojo con icono de cancelación) y banners de advertencia específicos en el modal de discrepancias.

## v3.8.18 (2026-06-01)
- **Optimización de Sincronización/Auditoría OSER**:
    - **Precisión de Fecha Programada**: Ahora el extractor de datos lee la fecha programada directamente desde la tabla `#floatIzquierda > table > tbody` del portal OSER, garantizando exactitud tanto en la sincronización normal como en el módulo de auditoría de cirugías pasadas.
    - **Respaldo Robusto**: Se mantiene un sistema de fallback basado en expresiones regulares para evitar fallos si el DOM del portal sufre variaciones.

## v2.3.8 (2026-04-24)
- **Corrección de Sincronización Quirúrgica**:
    - **Calendario**: Se implementó un filtrado robusto para ocultar cirugías canceladas (Baja Definitiva) de la agenda principal y del sidebar, eliminando las cirugías "fantasmas".
    - **Gestión de Suspensiones**: Se habilitó para el rol de **Internación** la capacidad de realizar suspensiones y bajas definitivas directamente desde el listado general, unificando permisos con la ficha de detalle.
    - **Consistencia Visual**: Se agregó la opción de "Baja Definitiva" en todos los módulos de suspensión para asegurar que las cirugías que no se operarán sean removidas de la planificación activa.


## v1.1.20 (2026-02-09)
- **Correcciones para Tablet y Drag & Drop**:
    - **Optimización de Monitor**: Se ajustó el diseño para mejorar la visibilidad en tablets en orientación horizontal (landscape), incluyendo scroll funcional y reducción de rellenos innecesarios.
    - **Soporte Táctil en Calendario**: Se implementó un polyfill de toque para habilitar la funcionalidad de arrastrar y soltar (Drag & Drop) nativa en dispositivos móviles y tablets.
    - **Robustez de Datos**: Se mejoró la gestión de datos en el Monitor para manejar correctamente casos donde los pacientes o médicos son devueltos como arreglos por la base de datos.

## v1.1.19 (2026-02-09)
- **Horarios de Inicio de Quirófano Configurables**:
    - Ahora es posible configurar una hora de inicio personalizada para cada quirófano desde la sección de Ajustes.
    - El calendario utiliza automáticamente esta hora para la primera cirugía del día y para recalcular los horarios al reordenar cirugías, permitiendo una gestión más flexible de la jornada quirúrgica.

## v1.1.18 (2026-02-06)
- **Buscador en Modal de Agendamiento**:
    - Se incorporó una barra de búsqueda en el modal "Agendar / Reprogramar" del calendario. Ahora es posible filtrar rápidamente las cirugías disponibles por nombre del paciente, procedimiento o médico, agilizando el proceso de asignación de turnos.

## v1.1.17 (2026-02-06)
- **Mejora Visual de Estados**:
    - Se agregó un indicador de **"FECHA RESERVADA"** para cirugías que tienen fecha pero cuya validación aún está pendiente. Esto permite identificar rápidamente casos como el de Germano Lia Beatríz, que ya tienen un lugar en el calendario pero requieren atención administrativa.

## v1.1.16 (2026-02-05)
- **Correcciones de Errores y Logs**:
    - **Solución a Subida de Archivos**: Se corrigió un error en la base de datos que impedía subir documentos ("Key is not present in table users"). Ahora se vinculan correctamente con el usuario actual.
    - **Mejora en Logs**: Se optimizó el registro de errores para que, en caso de fallo, muestre el mensaje real del error en lugar de "object Object", facilitando el diagnóstico futuro.

## v1.1.15 (2026-02-04)
- **Correcciones de Base de Datos**:
    - Se actualizó la restricción de seguridad (`constraint`) en la base de datos que impedía guardar cirugías con el nuevo estado "A la espera de fecha" (`waiting_date`).

## v1.1.14 (2026-02-04)
- **Correcciones**:
    - Se eliminó el mensaje de error `null` en los logs de auditoría al agendar desde el calendario.
    - Se quitó el bloqueo de fecha de autorización también en la vista de Calendario (para ser consistente con el Detalle).

## v1.1.13 (2026-02-04)
- **Alertas y Flexibilidad**:
    - Se eliminó el bloqueo para agendar cirugías sin fecha de autorización.
    - Nueva **Alerta Crítica URGENTE** a 3 días del evento si falta la autorización.
    - Registro automático de responsabilidad ("En gestión por") al consultar detalles de una alerta.

## v1.1.12 (2026-02-04)
- **Corrección de Discrepancias Visuales**:
    - Implementada "Promoción Visual" en Dashboard, Listado y Monitores. Esto asegura que pacientes con validaciones completas se vean como "Programadas" o "A la espera de fecha" incluso si su estado en la base de datos es antiguo.
    - Sincronización del buffer de 10 minutos en el Monitor público.

## v1.1.11 (2026-02-04)
- **Refinamiento de lógica de estados**:
    - Implementado estado `waiting_date` (A la espera de fecha).
    - Flexibilización de validación de Internación (ya no requiere fecha).
    - Auto-validación para rol Técnico al asignar fecha de cirugía.
    - Reseteo automático de validación de Quirófano en reprogramaciones y suspensiones.

## v1.1.10 (2026-02-04)
- **Correcciones de Auto-Finalización**: 
    - Se redujo el tiempo de espera (buffer) de 45 a **10 minutos** en todo el sistema.
    - Se restauró la funcionalidad de auto-finalización en el Listado General añadiendo los campos faltantes en la consulta de datos (`estimated_duration`).

## v1.1.9 (2026-02-04)
- **UI**: El campo "¿Lleva Prótesis?" ahora es visible siempre, incluso al crear una nueva solicitud de cirugía.

## v1.1.8 (2026-02-04)
- **Refinamiento de Prótesis**: Se eliminó el tildado automático del checkbox "¿Lleva Prótesis?" al seleccionar la obra social.
- **Validación de Consistencia**: Se agregó un aviso (modal) al guardar si se marcó que lleva prótesis pero no se han cargado materiales, para prevenir errores de carga.

## v1.1.7 (2026-02-04)
- **Validación de Ortopedia**: Se flexibilizó la lógica de validación; ahora solo es obligatoria si hay materiales cargados en la lista (marcar "¿Lleva Prótesis?" sin materiales ya no bloquea la programación).
- **UI**: Se movió la pregunta de "¿Lleva Prótesis?" a la izquierda, junto al título de la sección de materiales, para mejorar la visibilidad y el flujo de carga.

## v1.1.6 (2026-02-04)
- **Resultados (Drill-down)**: Implementada la funcionalidad de desglose de cirugías por médico. Al hacer clic en una fila de la tabla de profesionales, se abre un modal con el detalle de las cirugías contabilizadas (Fecha, Paciente, Procedimiento y Estado).

## v1.1.5 (2026-02-04)
- **Resultados**: Corregido error en los gráficos y tablas de la sección de Resultados. Las estadísticas de cirugías completadas por quirófano y por médico ahora se muestran correctamente al alinearse con los estados de la base de datos.

## v1.1.4 (2026-02-04)
- **Seguridad**: Corregidas políticas de RLS para `audit_logs` y `system_errors`. Las auditorías ahora se registran correctamente aun sin Supabase Auth.

## v1.1.3 (2026-02-04)
- **UI**: Se ocultó el ID de cirugía y el DNI debajo del nombre de los pacientes en el Dashboard y SurgeryList.
- **Correcciones de Visualización**:
    - Se unificó la lógica de "Auto-Inicio Visual" para incluir cirugías en estado de validación pendiente que ya cuentan con horario asignado.
    - Esto asegura que las cirugías que han comenzado en la práctica se reflejen correctamente como "En Curso" en el Dashboard y Monitor.

## v1.1.1 (2026-02-04)
- **Correcciones para Internación y Emergencias**:
    - Se corrigió la detección de "Nueva Cirugía" para el perfil de Internación (ruta `/#/nueva-cirugia`).
    - Se eliminó la obligación de completar fecha, hora y duración para el perfil de Internación, delegando la programación al Técnico.
    - Se flexibilizó la validación de fecha de autorización para cirugías con prioridad **Emergencia**.

## v1.1.0 (2026-02-04)
- **Seguridad y Permisos**:
    - Se solucionó el error de "permiso denegado" al cargar documentación. Se aplicaron permisos (GRANTS) correctos en el esquema `quirofano`.
- **Reglas de Negocio**:
    - **Restricción de Autorización**: Se implementó una validación que impide pasar una cirugía a estado "Programada" si no cuenta con fecha de autorización.
    - **Validación Temporal**: El sistema ahora bloquea el agendamiento si la fecha de la cirugía es anterior a la fecha de autorización.
    - **Consistencia en Calendario**: Las mismas validaciones se aplican al arrastrar cirugías (Drag & Drop) en la agenda.
- **Robustez del Sistema**:
    - **Auditoría Resiliente**: Se modificó el registro de auditoría para que sea no bloqueante, evitando que errores menores en los logs detengan la operativa principal.
    - **Silent Error Logging**: Se implementó un sistema de captura de errores silenciosos con un visor exclusivo para SuperAdmins (`/error-logs`).


## v1.0.10 (2026-02-03)
- **Mejoras Visuales**:
    - **Indicadores de Estado**: Se rediseñaron las etiquetas de estado en el Dashboard y Ortopedia. Ahora usan un estilo "pill" moderno con colores suaves, bordes sutiles y puntos indicadores (dots) para mejorar la legibilidad y estética.
    - **Animaciones**: Agregado efecto pulsante en estados activos.

## v1.0.9 (2026-02-03)
- **Corrección Crítica**:
    - **Persistencia de Estados**: Se solucionó un error que impedía guardar el estado "Completado" o "En Progreso" en las cirugías, lo que causaba que volvieran a su estado anterior al refrescar. El error se debía a un intento de actualizar un campo de fecha (`end_time`) no válido.

## v1.0.8 (2026-02-03)
- **Mejoras**:
    - **iOS**: Se agregó el icono de inicio para iPhone/iPad (Apple Touch Icon). Ahora al "Agregar a pantalla de inicio", se verá el logo de ITEO (la cruz).
    - **Monitor**: Se ajustó el Monitor para que funcione como una pantalla independiente (sin menú lateral) para evitar errores visuales en el botón de colapsar.

## v1.0.7 (2026-02-03)
- **Mejoras**:
    - **Monitor de Quirófano**: Se optimizó la visualización para que, cuando solo hay un quirófano activo, este ocupe el ancho completo de la pantalla, aprovechando mejor el espacio.

## v1.0.6 (2026-02-03)
- **Correcciones**:
    - Se arregló la lógica del **Calendario** para que las cirugías de días anteriores que quedaron como "Programadas" pasen automáticamente a "Realizadas" (color violeta) al abrir la agenda.

## v1.0.5 (2026-02-03)
- **UI/UX**:
    - Se reemplazó el **Favicon** por el nuevo diseño solicitado (Cruz ITEO).

## v1.0.4 (2026-02-03)
- **UI/UX**:
    - Se actualizó el **Favicon** del sitio utilizando el logo oficial de ITEO (azul).

## v1.0.3 (2026-02-03)
- **Correcciones**:
    - Se solucionó el error en navegadores donde intentar navegar a una ruta con espacios causaba pantalla en blanco (Fix crítico de navegación).
    - Se arregló el evento `onChange` faltante en el buscador de pacientes de "Nueva Cirugía".
- **Mejoras**:
    - **Auditoría Detallada**:
        - Se implementó el registro detallado de cambios (Diffs) en la edición de cirugías.
        - Se mejoró la visualización en la pantalla de Auditoría (`/audit`) para mostrar qué campos cambiaron específicamente.
        - Se habilitó la búsqueda por Nombre de Paciente y DNI en el historial de auditoría.

## v1.0.2 (2026-02-03)
- **Mejoras**:
    - Corrección de rutas de navegación.
    - Build de producción inicial estable.
