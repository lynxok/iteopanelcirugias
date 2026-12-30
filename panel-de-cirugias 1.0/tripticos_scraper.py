#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Trípticos Scraper & Sync Engine for ITEO Panel de Cirugías.
Handles:
1. 'relevar': Queries GlobalApp API for surgeries in date range, extracts diagnosis,
   AOTER catalog prestations with percentages, and surgical protocol & recargo from HC.
2. 'transfer_aoter': Automates SGAPI (AOTER) portal using Playwright with specialist credentials:
   fills order, patient data, hours, diagnosis, treatment, attachments, prestations, recargo,
   and surgical protocol, then confirms and saves.
"""

import sys
import os
import re
import json
import time
import hashlib
import base64
import socket
import urllib.request
import urllib.parse
import urllib.error
import http.cookiejar
from datetime import datetime, timedelta, timezone

def log(msg: str):
    print(f"[TRIPTICOS_LOG] {msg}", flush=True)

def load_aoter_catalog():
    catalog_path = os.path.join(os.path.dirname(__file__), "aoter_nomenclador.json")
    if not os.path.exists(catalog_path):
        return {}
    try:
        with open(catalog_path, "r", encoding="utf-8") as f:
            items = json.load(f)
            return {str(item.get("codigo", "")).strip(): item.get("practica", "") for item in items}
    except Exception as e:
        log(f"Error cargando catálogo AOTER: {e}")
        return {}

def _get_local_session_file() -> str:
    profile_base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    session_dir = os.path.join(profile_base, "PanelCirugias")
    os.makedirs(session_dir, exist_ok=True)
    return os.path.join(session_dir, "globalapp_session.json")


def _normalize_token_cookie(raw_token: str) -> str:
    clean = str(raw_token or "").strip()
    if not clean:
        return ""
    return clean if clean.startswith("token=") else f"token={clean}"


def _load_candidate_tokens(payload: dict) -> list:
    """Returns deduplicated GlobalApp 'token=...' cookies from local session file and Supabase cloud_session."""
    candidates = []
    session_file = _get_local_session_file()
    if os.path.exists(session_file):
        try:
            with open(session_file, "r", encoding="utf-8") as sf:
                state = json.load(sf)
            tok = _normalize_token_cookie(state.get("token_cookie") or "")
            if not tok:
                for c in (state.get("cookies") or []):
                    if c.get("name") == "token" and c.get("value") and "globalapp.ar" in str(c.get("domain") or ""):
                        tok = _normalize_token_cookie(c["value"])
                        break
            if tok:
                candidates.append(tok)
        except Exception:
            pass

    cloud_tok = _normalize_token_cookie(payload.get("session_cookie") or "")
    if cloud_tok and cloud_tok not in candidates:
        candidates.append(cloud_tok)
    return candidates


def _session_fingerprint(token_cookie: str) -> str:
    norm = _normalize_token_cookie(token_cookie)
    if not norm:
        return ""
    raw = norm[len("token="):]
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def _decode_jwt_meta(token_cookie: str) -> dict:
    norm = _normalize_token_cookie(token_cookie)
    if not norm:
        return {}
    raw = norm[len("token="):]
    parts = raw.split(".")
    if len(parts) < 2:
        return {}
    try:
        b64 = parts[1].replace("-", "+").replace("_", "/")
        b64 += "=" * ((4 - len(b64) % 4) % 4)
        payload = json.loads(base64.b64decode(b64).decode("utf-8"))
        out = {}
        iat = payload.get("iat")
        exp = payload.get("exp")
        if isinstance(iat, (int, float)) and iat > 0:
            out["tokenIat"] = datetime.fromtimestamp(iat, tz=timezone.utc).isoformat()
        if isinstance(exp, (int, float)) and exp > 0:
            out["tokenExp"] = datetime.fromtimestamp(exp, tz=timezone.utc).isoformat()
        if isinstance(iat, (int, float)) and isinstance(exp, (int, float)) and exp > iat:
            out["tokenTtlSeconds"] = int(exp - iat)
        return out
    except Exception:
        return {}


def _save_token_to_local_session(token_cookie: str):
    norm = _normalize_token_cookie(token_cookie)
    if not norm:
        return
    tok_val = norm[len("token="):]
    sid = _session_fingerprint(norm)
    now_ts = time.time()
    session_file = _get_local_session_file()
    try:
        state = {}
        if os.path.exists(session_file):
            with open(session_file, "r", encoding="utf-8") as sf:
                state = json.load(sf) or {}
        cookies = [c for c in (state.get("cookies") or []) if c.get("name") != "token"]
        cookies.append({
            "name": "token",
            "value": tok_val,
            "domain": ".globalapp.ar",
            "path": "/",
            "secure": True,
        })
        state["cookies"] = cookies
        state["token_cookie"] = norm
        state["session_id"] = sid
        state["login_at"] = now_ts
        state["last_alive_at"] = now_ts
        state["saved_at"] = now_ts
        with open(session_file, "w", encoding="utf-8") as sf:
            json.dump(state, sf, ensure_ascii=False)
    except Exception as e:
        log(f"Aviso: no se pudo actualizar globalapp_session.json: {e}")


def _build_globalapp_opener(token_cookie: str = ""):
    cj = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
    headers = [
        ("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"),
        ("Origin", "https://er.globalapp.ar"),
        ("Referer", "https://er.globalapp.ar/"),
        ("Accept", "application/json, text/plain, */*")
    ]
    norm = _normalize_token_cookie(token_cookie)
    if norm:
        headers.append(("Cookie", norm))
    opener.addheaders = headers
    return opener, cj


def _ga_get_json(opener, url: str, retries: int = 3, base_delay: float = 3.0):
    """GET JSON a GlobalApp con espera directa ante HTTP 429 y backoff corto ante 502/503/504 o timeout."""
    short_waits = [3, 10, 20]
    max_attempts = max(retries, 3) + 1
    for attempt in range(max_attempts):
        try:
            req = urllib.request.Request(url)
            return json.loads(opener.open(req, timeout=20).read().decode("utf-8"))
        except urllib.error.HTTPError as he:
            if he.code == 429 and attempt < 2:
                wait_s = 25.0
                if he.headers:
                    ra = he.headers.get("Retry-After")
                    if ra:
                        try:
                            parsed = float(ra)
                            if parsed > 0:
                                wait_s = parsed
                        except ValueError:
                            pass
                log(f"  [Retry {attempt + 1}/2] GlobalApp HTTP 429 (rate limit), esperando {wait_s:.0f}s...")
                time.sleep(wait_s)
                continue
            if he.code in (502, 503, 504) and attempt < len(short_waits):
                wait_s = short_waits[attempt]
                log(f"  [Retry {attempt + 1}/{len(short_waits)}] GlobalApp HTTP {he.code}, esperando {wait_s:.0f}s...")
                time.sleep(wait_s)
                continue
            raise
        except (urllib.error.URLError, TimeoutError) as ue:
            if attempt < len(short_waits):
                wait_s = short_waits[attempt]
                log(f"  [Retry {attempt + 1}/{len(short_waits)}] Error de red/timeout GlobalApp ({ue}), esperando {wait_s:.0f}s...")
                time.sleep(wait_s)
                continue
            raise


def login_globalapp(email, password):
    opener, cj = _build_globalapp_opener()
    login_data = json.dumps({
        "email": email,
        "password": password,
        "gethash": True,
        "token": ""
    }).encode("utf-8")
    req = urllib.request.Request(
        "https://api.er.globalapp.ar/api/usuarios/login-user",
        data=login_data,
        headers={"Content-Type": "application/json"}
    )
    res = json.loads(opener.open(req).read().decode("utf-8"))
    token_cookie = ""
    for c in cj:
        if c.name == "token" and c.value:
            token_cookie = f"token={c.value}"
            break
    if not token_cookie and isinstance(res, dict) and res.get("token"):
        token_cookie = _normalize_token_cookie(res["token"])
        opener, _ = _build_globalapp_opener(token_cookie)
    if token_cookie:
        _save_token_to_local_session(token_cookie)
    return opener, res, token_cookie

def relevar_cirugias(payload):
    desde = payload.get("desde")
    hasta = payload.get("hasta")
    email = payload.get("globalapp_user") or os.environ.get("GLOBALAPP_USER") or "administracion@iteosrl.com.ar"
    password = payload.get("globalapp_password") or os.environ.get("GLOBALAPP_PASSWORD") or "12345678"

    if not desde or not hasta:
        return {"success": False, "error": "Parámetros 'desde' y 'hasta' son obligatorios"}

    log(f"Iniciando relevamiento GlobalApp desde {desde} hasta {hasta}...")
    aoter_catalog = load_aoter_catalog()
    log(f"Catálogo oficial AOTER cargado: {len(aoter_catalog)} prácticas activas.")

    iso_start = f"{desde}T03:00:00.000Z"
    dt_end = (datetime.strptime(hasta, "%Y-%m-%d") + timedelta(days=1)).strftime("%Y-%m-%d")
    iso_end = f"{dt_end}T02:59:59.999Z"

    filter_json = json.dumps({"inicio": {"between": [iso_start, iso_end]}})
    url = (
        f"https://api.er.globalapp.ar/api/parte-quirurgico/get-all?sinPrestaciones=false&count=true&order=[[%22inicio%22,%22DESC%22]]"
        f"&filters={urllib.parse.quote(filter_json)}"
        f"&includes=[%7B%22model%22:%22quirofano%22%7D,%7B%22model%22:%22paciente%22%7D,%7B%22model%22:%22internacionesPatologia%22%7D,"
        f"%7B%22model%22:%22cobertura%22%7D,%7B%22model%22:%22internaciones%22,%22attributes%22:[%22id%22,%22ingresofecha%22,%22numerointernacion%22]%7D,"
        f"%7B%22model%22:%22medico%22,%22attributes%22:[%22id%22,%22nombre%22,%22matricula%22],%22through%22:%7B%22attributes%22:[%22rol%22]%7D%7D]"
        f"&pageSize=200&page=1"
    )

    opener = None
    partes_data = None
    fresh_session_token = ""
    used_token = ""
    session_outcome = "reused"
    expired_token_sid = ""

    # 1. Reutilizar cookie de sesión guardada (local o cloud_session) antes de intentar /login-user
    for cand_tok in _load_candidate_tokens(payload):
        try:
            cand_opener, _ = _build_globalapp_opener(cand_tok)
            req_partes = urllib.request.Request(url)
            partes_data = json.loads(cand_opener.open(req_partes).read().decode("utf-8"))
            opener = cand_opener
            used_token = cand_tok
            session_outcome = "reused"
            log("Sesión de GlobalApp reutilizada sin requerir nuevo login.")
            break
        except urllib.error.HTTPError as he:
            if he.code in (401, 403):
                expired_token_sid = _session_fingerprint(cand_tok)
                log(f"Cookie guardada rechazada ({he.code}); buscando alternativa...")
                continue
            return {"success": False, "error": f"Error consultando partes quirúrgicos ({he.code}): {he.reason}"}
        except Exception as e:
            return {"success": False, "error": f"Error consultando partes quirúrgicos: {str(e)}"}

    # 2. Fallback a login API solo si no hubo sesión previa válida
    if opener is None:
        try:
            opener, _, fresh_session_token = login_globalapp(email, password)
            used_token = fresh_session_token
            session_outcome = "login_auto"
            log("Sesión autenticada en GlobalApp con éxito.")
            req_partes = urllib.request.Request(url)
            partes_data = json.loads(opener.open(req_partes).read().decode("utf-8"))
        except urllib.error.HTTPError as he:
            err_body = ""
            try:
                err_body = he.read().decode("utf-8", errors="ignore")[:240]
            except Exception:
                pass
            return {
                "success": False,
                "auth_required": True,
                "sessionTelemetry": {
                    "outcome": "challenge_required",
                    "hadChallenge": True,
                    "previousSessionId": expired_token_sid or None,
                    "hostName": socket.gethostname(),
                    "detail": f"HTTP {he.code} {err_body}".strip()[:240],
                },
                "error": (
                    f"GlobalApp rechazó el login automático ({he.code}). "
                    f"Completá el inicio de sesión manualmente desde el botón 'GlobalApp: Iniciar sesión' o en Configuración > Puente GlobalApp y volvé a relevar."
                    + (f" [{err_body}]" if err_body else "")
                )
            }
        except Exception as e:
            return {"success": False, "error": f"Error autenticando/consultando GlobalApp: {str(e)}"}

    rows = (partes_data or {}).get("rows", [])
    total_count = int((partes_data or {}).get("count") or len(rows))
    page_num = 1
    while len(rows) < total_count:
        page_num += 1
        url_page = url.replace("&page=1", f"&page={page_num}")
        next_data = _ga_get_json(opener, url_page)
        next_rows = (next_data or {}).get("rows", [])
        if not next_rows:
            break
        rows.extend(next_rows)
    if page_num > 1:
        log(f"Se obtuvieron {len(rows)}/{total_count} partes quirúrgicos en {page_num} página(s).")
    log(f"Partes quirúrgicos recuperados en GlobalApp: {len(rows)}")

    # Médicos traumatólogos informados desde el Panel de Cirugías (quirofano.doctors)
    trauma_doctors = payload.get("trauma_doctors") or []
    panel_trauma_names = set()
    panel_trauma_licenses = set()
    for td in trauma_doctors:
        fn = str(td.get("full_name") or td.get("name") or "").strip().upper()
        lic = str(td.get("license_number") or "").strip()
        if fn:
            panel_trauma_names.add(fn)
        if lic:
            panel_trauma_licenses.add(lic)

    if panel_trauma_names:
        log(f"Filtro de Médicos del Panel: {len(panel_trauma_names)} traumatólogos activos recibidos.")

    partes_procesados = []

    for idx, p in enumerate(rows, start=1):
        pid = p.get("id")
        np = p.get("numero_parte")
        pac = p.get("paciente", {})
        idint = p.get("idinternacion")
        medicos = p.get("medicos", [])

        # Determinar especialista principal
        espe = next((m for m in medicos if "espe" in str(m.get("parteQuirurgicoProfesionales", {}).get("rol", "")).lower()), None)
        if not espe:
            espe = next((m for m in medicos if "ciruj" in str(m.get("parteQuirurgicoProfesionales", {}).get("rol", "")).lower()), None)
        if not espe and medicos:
            espe = next((m for m in medicos if not any(x in str(m.get("parteQuirurgicoProfesionales", {}).get("rol", "")).lower() for x in ["ayu", "anes"])), medicos[0])
        espe = espe or {}

        espe_id = espe.get("id")
        espe_nombre = str(espe.get("nombre") or "").strip().upper()
        espe_matricula = str(espe.get("matricula") or "").strip()

        # 1. Filtro estricto por especialidad Traumatología según Panel de Cirugías
        if panel_trauma_names or panel_trauma_licenses:
            es_trauma_panel = False
            if espe_nombre and len(espe_nombre) >= 3:
                es_trauma_panel = (
                    espe_nombre in panel_trauma_names
                    or any(
                        (len(tn) >= 4 and tn in espe_nombre)
                        or (len(espe_nombre) >= 4 and espe_nombre in tn)
                        for tn in panel_trauma_names
                    )
                )
            if not es_trauma_panel and espe_matricula:
                es_trauma_panel = espe_matricula in panel_trauma_licenses

            if not es_trauma_panel:
                log(f"[{idx}/{len(rows)}] Omitiendo parte #{np or pid} - Especialista '{espe_nombre}' (Mat: {espe_matricula}) no figura como Traumatólogo en el Panel de Cirugías.")
                continue
        ayu1 = next((m for m in medicos if "1" in str(m.get("parteQuirurgicoProfesionales", {}).get("rol", ""))), {})
        ayu2 = next((m for m in medicos if "2" in str(m.get("parteQuirurgicoProfesionales", {}).get("rol", ""))), {})
        anes = next((m for m in medicos if "Anes" in str(m.get("parteQuirurgicoProfesionales", {}).get("rol", ""))), {})
        tipo_anestesia = str(p.get("anestesia") or "").strip()

        pac_nombre = pac.get("nombre", "").strip().upper()
        pac_dni = pac.get("numerodocumento", "") or ""
        pac_fnac = pac.get("fechanacimiento", "") or ""
        pac_sexo = pac.get("sexo", "") or ""

        def _to_art_date_time(raw_dt, fallback_date, fallback_time):
            s = str(raw_dt or "").strip()
            if not s:
                return fallback_date, fallback_time
            try:
                clean = s.replace("Z", "+00:00")
                dt = datetime.fromisoformat(clean)
                if dt.tzinfo is not None and dt.utcoffset() == timedelta(0):
                    dt = dt - timedelta(hours=3)
                return dt.strftime("%Y-%m-%d"), dt.strftime("%H:%M")
            except Exception:
                d_part = s[:10] if len(s) >= 10 else fallback_date
                t_part = s[11:16] if len(s) >= 16 else fallback_time
                return d_part, t_part

        inicio_raw = str(p.get("inicio", ""))
        fin_raw = str(p.get("fin", ""))
        fecha_cirugia, hora_inicio = _to_art_date_time(inicio_raw, desde, "08:00")
        _, hora_fin = _to_art_date_time(fin_raw, fecha_cirugia, "09:00")

        obra_social = p.get("cobertura", {}).get("nombre", "") or ""

        log(f"[{idx}/{len(rows)}] Procesando parte #{np or pid} - {pac_nombre} ({fecha_cirugia})...")

        # 1. Obtener diagnóstico, egreso y número de autorización (NUC) de internación
        diag_str = ""
        tratamiento_str = ""
        egreso_fecha = None
        autorizacion_num = ""
        prestaciones = []
        first_int = None
        pac_id = p.get("idpaciente") or pac.get("id")

        def _to_art_date(raw_dt):
            s = str(raw_dt or "").strip()
            if not s:
                return ""
            try:
                clean = s.replace("Z", "+00:00")
                dt = datetime.fromisoformat(clean)
                if dt.tzinfo is not None and dt.utcoffset() == timedelta(0):
                    dt = dt - timedelta(hours=3)
                return dt.strftime("%Y-%m-%d")
            except Exception:
                return s[:10]

        def _pick_internacion(rows_list, target_date):
            if not rows_list:
                return None
            # 1) Internación cuyo rango [ingreso, egreso] contiene la fecha de cirugía
            for row in rows_list:
                ing_d = _to_art_date(row.get("ingresofecha"))
                egr_d = _to_art_date(row.get("egresofecha") or row.get("altafecha"))
                if ing_d and ing_d <= target_date and (not egr_d or target_date <= egr_d):
                    return row
            # 2) Fallback: internación más cercana (±2 días)
            try:
                t_dt = datetime.strptime(target_date, "%Y-%m-%d").date()
                best = None
                best_diff = 999
                for row in rows_list:
                    ing_d = _to_art_date(row.get("ingresofecha"))
                    if not ing_d:
                        continue
                    diff = abs((datetime.strptime(ing_d, "%Y-%m-%d").date() - t_dt).days)
                    if diff <= 2 and diff < best_diff:
                        best = row
                        best_diff = diff
                return best
            except Exception:
                return None

        if idint:
            try:
                f_int = urllib.parse.quote(json.dumps({"id": idint}))
                inc_int = urllib.parse.quote(json.dumps([{"model": "paciente"}, {"model": "cobertura"}, {"model": "planCobertura"}]))
                url_int = f"https://api.er.globalapp.ar/api/internaciones/get-all?filters={f_int}&includes={inc_int}&pageSize=1&page=1"
                int_resp = _ga_get_json(opener, url_int)
                int_rows = int_resp.get("rows", [])
                if int_rows:
                    first_int = int_rows[0]
            except Exception as e:
                log(f"  Aviso al consultar datos de internación #{idint}: {e}")

        # Fallback por idpaciente cuando el parte quirúrgico vino sin idinternacion vinculado
        if not first_int and pac_id:
            try:
                f_int_pac = urllib.parse.quote(json.dumps({"idpaciente": pac_id}))
                inc_int_pac = urllib.parse.quote(json.dumps([{"model": "paciente"}, {"model": "cobertura"}, {"model": "planCobertura"}]))
                url_int_pac = f"https://api.er.globalapp.ar/api/internaciones/get-all?filters={f_int_pac}&includes={inc_int_pac}&order=[[%22ingresofecha%22,%22DESC%22]]&pageSize=20&page=1"
                int_pac_resp = _ga_get_json(opener, url_int_pac)
                matched_int = _pick_internacion(int_pac_resp.get("rows", []), fecha_cirugia)
                if matched_int:
                    first_int = matched_int
                    idint = matched_int.get("id")
                    log(f"  [Fallback Internación] Parte #{np or pid} vinculado a internación #{idint} por paciente ({pac_nombre}).")
            except Exception as e:
                log(f"  Aviso al buscar internación por paciente #{pac_id}: {e}")

        tiene_internacion_globalapp = bool(first_int)

        if first_int:
            # Capturar número de autorización de internación (NUC)
            raw_auth = first_int.get("autorizacionnumero")
            if raw_auth is not None:
                autorizacion_num = str(raw_auth).strip()

            # Capturar fecha de egreso o alta
            raw_egreso = first_int.get("egresofecha") or first_int.get("altafecha")
            if raw_egreso:
                egreso_fecha = str(raw_egreso).strip()

            int_diags = first_int.get("intDiagnosticos", [])
            for d in int_diags:
                td = d.get("turnoDiagnostico", {})
                d_name = td.get("diagnostico") or td.get("codigo")
                if d_name:
                    diag_str = d_name.strip().upper()
                    break

        if idint:

            # 2. Consultar prestaciones de internación y filtrar con AOTER
            try:
                f_p = urllib.parse.quote(json.dumps({"idinternacion": idint}))
                inc_p = urllib.parse.quote(json.dumps([{"model": "prestacion"}]))
                url_p = f"https://api.er.globalapp.ar/api/internaciones-prestaciones/get-all?filters={f_p}&includes={inc_p}"
                prest_resp = _ga_get_json(opener, url_p)
                prest_rows = prest_resp if isinstance(prest_resp, list) else prest_resp.get("rows", [])

                for pr in prest_rows:
                    pr_fecha = str(pr.get("fecha") or "")[:10]
                    # Solo contemplar las prestaciones que se realizaron ese día (fecha de cirugía)
                    if pr_fecha and pr_fecha != fecha_cirugia:
                        continue

                    prest_obj = pr.get("prestacion") or {}
                    cod = str(prest_obj.get("codigo") or pr.get("codigo") or "").strip()
                    desc = prest_obj.get("descripcion") or pr.get("nombre") or ""

                    # Validar si el código pertenece al nomenclador AOTER
                    is_aoter = cod in aoter_catalog
                    pct_esp = pr.get("porc_especialista", 100)
                    pct_ay1 = pr.get("porc_ayudante1", 100)
                    pct_ay2 = pr.get("porc_ayudante2", 100)

                    if is_aoter:
                        if not tratamiento_str:
                            tratamiento_str = aoter_catalog.get(cod) or desc
                        prestaciones.append({
                            "codigo": cod,
                            "descripcion": aoter_catalog.get(cod) or desc,
                            "porcentaje_especialista": pct_esp if pct_esp is not None else 100,
                            "porcentaje_ayudante_1": pct_ay1 if pct_ay1 is not None else 100,
                            "porcentaje_ayudante_2": pct_ay2 if pct_ay2 is not None else 100
                        })
            except Exception as e:
                log(f"  Aviso al consultar prestaciones de internación #{idint}: {e}")

        # 3. Consultar Historia Clínica para Protocolo Quirúrgico y Recargo
        recargo_checkbox_vals = []
        protocolo_text = ""
        protocolo_parts = []
        PROTOCOLO_LABELS = (
            "PROTOCOLO",
            "PARTE OPERATORIO",
            "DESCRIPCION QUIRURGICA",
            "DESCRIPCIÓN QUIRÚRGICA",
            "TECNICA QUIRURGICA",
            "TÉCNICA QUIRÚRGICA",
            "INFORME OPERATORIO",
        )

        def _extract_hc_regs(hc_regs):
            for reg in hc_regs:
                rid = reg.get("_id")
                if not rid:
                    continue
                det_data = _ga_get_json(opener, f"https://api.er.globalapp.ar/api/historia-clinica-get-registros/{rid}")
                comps = det_data.get("datos", {}).get("componentes", [])
                for c in comps:
                    lbl = str(c.get("label", "")).upper()
                    if any(k in lbl for k in PROTOCOLO_LABELS):
                        val = str(c.get("valor", "") or "").strip()
                        if val and val not in protocolo_parts:
                            protocolo_parts.append(val)
                    elif "RECARGO" in lbl:
                        # Puede ser Checkbox con opciones ['5%', '20%', '25%', '30%'] y valor [true, false, ...]
                        opcs = c.get("opciones") or []
                        vals = c.get("valor")
                        if isinstance(vals, list):
                            for i, v in enumerate(vals):
                                if v is True and i < len(opcs):
                                    recargo_checkbox_vals.append(str(opcs[i]).strip())
                        elif isinstance(vals, str) and vals.strip():
                            recargo_checkbox_vals.append(vals.strip())

        hc_rate_limited = False
        if np:
            try:
                np_variants = [np, str(np)]
                if str(np).isdigit():
                    np_variants.append(int(str(np)))
                q_hc = urllib.parse.quote(json.dumps({"datos.numero_parte": {"$in": np_variants}}))
                hc_resp = _ga_get_json(opener, f"https://api.er.globalapp.ar/api/historia-clinica-get-registros?page=1&pageSize=10&query={q_hc}")
                _extract_hc_regs(hc_resp.get("registros", []))
            except urllib.error.HTTPError as he_hc:
                if he_hc.code == 429:
                    hc_rate_limited = True
                log(f"  Aviso al consultar protocolo quirúrgico #{np}: {he_hc}")
            except Exception as e:
                log(f"  Aviso al consultar protocolo quirúrgico #{np}: {e}")

        # Fallback por internación / paciente si no apareció protocolo por numero_parte
        pac_id = (pac or {}).get("id")
        if not protocolo_parts and not hc_rate_limited and (idint or pac_id):
            try:
                or_filters = []
                if idint:
                    or_filters.extend([
                        {"id_internacion": idint},
                        {"internacion_id": idint},
                        {"datos.id_internacion": idint},
                    ])
                if pac_id:
                    or_filters.extend([
                        {"paciente_id": pac_id},
                        {"id_paciente": pac_id},
                    ])
                q_fb = urllib.parse.quote(json.dumps({"$or": or_filters}))
                fb_resp = _ga_get_json(opener, f"https://api.er.globalapp.ar/api/historia-clinica-get-registros?page=1&pageSize=15&query={q_fb}")
                _extract_hc_regs(fb_resp.get("registros", []))
                if protocolo_parts:
                    log(f"  [Fallback HC] Protocolo recuperado por internación/paciente para parte #{np}")
            except Exception as e_fb:
                log(f"  Aviso en fallback de protocolo quirúrgico #{np}: {e_fb}")

        # Fallback en campos de texto del propio objeto parte
        if not protocolo_parts:
            for field_name in ("protocolo", "protocolo_quirurgico", "descripcion_quirurgica", "observaciones"):
                raw_val = str(p.get(field_name) or "").strip()
                if raw_val:
                    protocolo_parts.append(raw_val)
                    log(f"  [Fallback Parte] Protocolo recuperado desde '{field_name}' para parte #{np}")
                    break

        if protocolo_parts:
            protocolo_text = "\n\n".join(protocolo_parts)

        # Si no hubo prestaciones quirúrgicas principales cargadas en internación (o solo vino radioscopía 340907),
        # buscar prácticas quirúrgicas en el texto del protocolo operatorio
        tiene_practica_quirurgica_base = any(p.get('codigo') != '340907' for p in prestaciones)
        if not tiene_practica_quirurgica_base and protocolo_text:
            # 1. Búsqueda de códigos NUN alfanuméricos (ej: PC.08.03, PP.07.07, MS.07.02)
            for m in re.finditer(r'(?:(?:cod(?:igo|\.|\:)?\s*)?nun\s*[:\s]*|cod(?:igo|\.|\:)?\s*[:\s]*)([A-Z]{2}[\.\s]?\d{2}[\.\s]?\d{2})', protocolo_text, re.IGNORECASE):
                c_clean = re.sub(r'[^A-Za-z0-9]', '', m.group(1)).upper()
                desc = aoter_catalog.get(c_clean, "Práctica Quirúrgica AOTER")
                if not any(p['codigo'] == c_clean for p in prestaciones):
                    log(f"  [Auto-Detección NUN] Encontrado código {c_clean} en texto de protocolo: {desc}")
                    prestaciones.append({
                        "codigo": c_clean,
                        "descripcion": desc,
                        "porcentaje_especialista": 100,
                        "porcentaje_ayudante_1": 100,
                        "porcentaje_ayudante_2": 100
                    })
                    if not tratamiento_str:
                        tratamiento_str = desc

            # 2. Búsqueda de códigos numéricos tradicionales (ej: 120406, 1210406, 1240704, 1240803)
            for m in re.finditer(r'(?:cod(?:igo|\.|\:)?\s*)?(\d{2,3}[\.\-]?\d{2}[\.\-]?\d{2})', protocolo_text, re.IGNORECASE):
                c_raw = m.group(1)
                c_clean = re.sub(r'[^0-9]', '', c_raw)
                if (len(c_clean) in (6, 7)) and c_clean in aoter_catalog:
                    desc = aoter_catalog[c_clean]
                    if not any(p['codigo'] == c_clean for p in prestaciones):
                        log(f"  [Auto-Detección] Encontrado código AOTER {c_clean} en texto de protocolo: {desc}")
                        prestaciones.append({
                            "codigo": c_clean,
                            "descripcion": desc,
                            "porcentaje_especialista": 100,
                            "porcentaje_ayudante_1": 100,
                            "porcentaje_ayudante_2": 100
                        })
                        if not tratamiento_str:
                            tratamiento_str = desc

            # 3. Detección semántica de procedimientos quirúrgicos ortopédicos frecuentes en el protocolo
            proto_upper = protocolo_text.upper()
            if not any(p.get('codigo') != '340907' for p in prestaciones):
                if "THOMPSON" in proto_upper or "REEMPLAZO PARCIAL DE CADERA" in proto_upper or "PROTESIS PARCIAL DE CADERA" in proto_upper:
                    cod_t = "1240704"
                    desc_t = aoter_catalog.get(cod_t, "Reemplazo parcial de cadera")
                    log(f"  [Auto-Detección Semántica] Detectada prótesis de Thompson / Reemplazo parcial de cadera -> {cod_t}: {desc_t}")
                    prestaciones.append({
                        "codigo": cod_t,
                        "descripcion": desc_t,
                        "porcentaje_especialista": 100,
                        "porcentaje_ayudante_1": 100,
                        "porcentaje_ayudante_2": 100
                    })
                    if not tratamiento_str:
                        tratamiento_str = desc_t
                elif "ARTROPLASTIA TOTAL DE CADERA" in proto_upper or "PROTESIS TOTAL DE CADERA" in proto_upper or "RTC" in proto_upper:
                    cod_t = "1240803"
                    desc_t = aoter_catalog.get(cod_t, "Artroplastia total de cadera")
                    log(f"  [Auto-Detección Semántica] Detectada Artroplastia total de cadera -> {cod_t}: {desc_t}")
                    prestaciones.append({
                        "codigo": cod_t,
                        "descripcion": desc_t,
                        "porcentaje_especialista": 100,
                        "porcentaje_ayudante_1": 100,
                        "porcentaje_ayudante_2": 100
                    })
                    if not tratamiento_str:
                        tratamiento_str = desc_t

        # Detección de Recargos y Radioscopía:
        # Semántica estricta de recargos:
        # - Radioscopía (340907): NUNCA puede tener 25%, es estrictamente 5%.
        # - Si tiene 5%: es porque se hizo Radioscopía.
        # - Si tiene 20%: es sobrecargo por edad (>65 años o pediátrico).
        # - Si tiene 25%: es porque se hizo Radioscopía (5%) + sobrecargo por edad (20%).
        # - Si tiene 30%: recargo adicional según nomenclador/convenio.
        # Los porcentajes de recargo son sobre TODAS las prácticas quirúrgicas cargadas.
        has_radioscopia_en_cirugia = any(p['codigo'] == '340907' for p in prestaciones) or bool(
            re.search(r'\b(?:radioscopia|radioscopias|arco\s*en\s*c|340907)\b', protocolo_text, re.IGNORECASE)
        )
        has_checkbox_5 = "5%" in recargo_checkbox_vals or bool(re.search(r'\b5\s*%\b', protocolo_text, re.IGNORECASE))
        has_checkbox_20 = "20%" in recargo_checkbox_vals or bool(re.search(r'\b20\s*%\b', protocolo_text, re.IGNORECASE))
        has_checkbox_25 = "25%" in recargo_checkbox_vals or bool(re.search(r'\b25\s*%\b', protocolo_text, re.IGNORECASE))
        has_checkbox_30 = "30%" in recargo_checkbox_vals or bool(re.search(r'\b30\s*%\b', protocolo_text, re.IGNORECASE))

        # También detectar recargo si alguna fila de GlobalApp vino con porcentaje_especialista en (5, 20, 25, 30)
        for _p in prestaciones:
            if str(_p.get("codigo") or "").strip() == "340907":
                continue
            _pct_e = _p.get("porcentaje_especialista")
            if _pct_e == 5:
                has_checkbox_5 = True
            elif _pct_e == 20:
                has_checkbox_20 = True
            elif _pct_e == 25:
                has_checkbox_25 = True
            elif _pct_e == 30:
                has_checkbox_30 = True

        # Consolidar un único recargo y motivo para aplicar directamente en la fila de la prestación (sin duplicar código)
        recargo_pct = 0
        motivo_recargo = ""
        if has_checkbox_25 or ((has_checkbox_5 or has_radioscopia_en_cirugia) and has_checkbox_20):
            recargo_pct = 25
            motivo_recargo = "IDI más Urgencia/Edad"
        elif has_checkbox_20:
            recargo_pct = 20
            motivo_recargo = "Urgencia/Edad"
        elif has_checkbox_5 or has_radioscopia_en_cirugia:
            recargo_pct = 5
            motivo_recargo = "IDI"
        elif has_checkbox_30:
            recargo_pct = 30
            motivo_recargo = ""

        # Prácticas principales quirúrgicas:
        # Excluir radioscopía (340907) y excluir filas previas que vinieran con porcentajes de recargo (ej: 5%, 20%, 25%)
        # Desduplicar por código para que NUNCA se compute dos veces el mismo procedimiento
        prestaciones_quirurgicas = []
        codigos_principales_vistos = set()

        for p in prestaciones:
            cod = str(p.get('codigo') or '').strip()
            # Ignorar radioscopía directa ya que se procesa como recargo del 5%
            if cod == '340907':
                continue
            # Ignorar si ya vino con porcentaje de recargo en internación para no duplicar
            pct_e = p.get('porcentaje_especialista')
            if pct_e is not None and pct_e in (5, 20, 25, 30):
                continue
            # Desduplicar práctica base
            if cod not in codigos_principales_vistos:
                codigos_principales_vistos.add(cod)
                prestaciones_quirurgicas.append(p)

        if not prestaciones_quirurgicas and prestaciones:
            # Si solo vino 340907 y no hubo otra, mantenerla como único registro
            prestaciones_quirurgicas = [p for p in prestaciones if p.get('codigo') == '340907'][:1]

        prestaciones_finales = []
        for p in prestaciones_quirurgicas:
            es_radio = p["codigo"] == "340907"
            prestaciones_finales.append({
                "codigo": p["codigo"],
                "descripcion": p["descripcion"],
                "porcentaje_especialista": 100,
                "porcentaje_ayudante_1": 100,
                "porcentaje_ayudante_2": 100,
                "recargo": 0 if es_radio else recargo_pct,
                "motivo_recargo": "" if es_radio else motivo_recargo,
                "tipo": "principal"
            })

        recargo_display = f"{recargo_pct}%" if recargo_pct else ""

        # Formar el texto de Tratamiento con la descripción de los códigos utilizados como práctica/s
        descripciones_practicas = []
        for pf in prestaciones_finales:
            if pf.get("tipo") == "principal" and pf.get("descripcion"):
                descripciones_practicas.append(pf["descripcion"])

        if descripciones_practicas:
            tratamiento_str = " + ".join(dict.fromkeys(descripciones_practicas))
        elif not tratamiento_str and prestaciones_finales:
            tratamiento_str = " + ".join(dict.fromkeys(pf["descripcion"] for pf in prestaciones_finales if pf.get("descripcion")))

        partes_procesados.append({
            "id": f"ga_{pid}",
            "parte_id": pid,
            "numero_parte": np,
            "idinternacion": idint,
            "fecha_cirugia": fecha_cirugia,
            "hora_inicio": hora_inicio,
            "hora_fin": hora_fin,
            "paciente_nombre": pac_nombre,
            "paciente_dni": pac_dni,
            "paciente_nuc": autorizacion_num,
            "paciente_fecha_nacimiento": pac_fnac[:10] if pac_fnac else "",
            "paciente_sexo": "Femenino" if "F" in pac_sexo.upper() else ("Masculino" if "M" in pac_sexo.upper() else pac_sexo),
            "obra_social": obra_social,
            "convenio": obra_social,
            "especialista_nombre": espe.get("nombre", "").strip().upper(),
            "especialista_matricula": str(espe.get("matricula", "") or "").strip(),
            "ayudante_1_nombre": ayu1.get("nombre", "").strip().upper() if ayu1 else "",
            "ayudante_1_matricula": str(ayu1.get("matricula", "") or "").strip() if ayu1 else "",
            "ayudante_2_nombre": ayu2.get("nombre", "").strip().upper() if ayu2 else "",
            "ayudante_2_matricula": str(ayu2.get("matricula", "") or "").strip() if ayu2 else "",
            "anestesista_nombre": anes.get("nombre", "").strip().upper() if anes else "",
            "anestesista_matricula": str(anes.get("matricula", "") or "").strip() if anes else "",
            "tipo_anestesia": tipo_anestesia,
            "diagnostico": diag_str,
            "tratamiento": tratamiento_str,
            "protocolo_operatorio": protocolo_text,
            "recargo": recargo_display,
            "prestaciones": prestaciones_finales,
            "egreso_fecha": egreso_fecha,
            "tiene_egreso": bool(egreso_fecha),
            "tiene_internacion_globalapp": tiene_internacion_globalapp,
            "adjuntos": [],
            "selected": False,
            "matched_panel": False
        })
        time.sleep(0.45)

    log(f"Relevamiento completado con éxito: {len(partes_procesados)} cirugías procesadas.")
    out = {
        "success": True,
        "partes": partes_procesados,
        "sessionTelemetry": {
            "sessionId": _session_fingerprint(used_token),
            "outcome": session_outcome,
            "hadChallenge": False,
            "previousSessionId": expired_token_sid or None,
            "hostName": socket.gethostname(),
            **_decode_jwt_meta(used_token),
        },
    }
    if fresh_session_token:
        out["session_token"] = fresh_session_token
    return out

_OSER_TO_VARIAS = {"121": "MS", "122": "RO", "123": "PP", "124": "PC", "125": "CO"}
_VARIAS_TO_OSER = {v: k for k, v in _OSER_TO_VARIAS.items()}


def convert_code_for_obra_social(code: str, obra_social: str) -> str:
    """Convierte códigos OSER (121xxxx..125xxxx) a Obras Sociales Varias (MSxxxx..COxxxx) y viceversa."""
    c = str(code or "").strip().upper().replace(".", "")
    if not c:
        return c
    is_oser = "OSER" in (obra_social or "").upper()
    if not is_oser:
        if len(c) == 7 and c[:3] in _OSER_TO_VARIAS:
            return _OSER_TO_VARIAS[c[:3]] + c[3:]
    else:
        if len(c) == 6 and c[:2] in _VARIAS_TO_OSER:
            return _VARIAS_TO_OSER[c[:2]] + c[2:]
    return c


def transfer_aoter(payload):
    from playwright.sync_api import sync_playwright

    surgeries = payload.get("surgeries", [])
    professionals = payload.get("professionals", [])
    show_browser = bool(payload.get("show_browser", False))
    dry_run = bool(payload.get("dry_run", False))

    if not surgeries:
        return {"success": False, "error": "No se recibieron cirugías para transferir a AOTER"}

    log(f"Iniciando transferencia a AOTER SGAPI ({len(surgeries)} cirugías seleccionadas)...")
    log(f"Modo de visualización: {'Navegador en pantalla (Visible)' if show_browser else 'Segundo plano (Headless)'}")

    # Index professionals by doctor_name normalized
    prof_map = {}
    for p in professionals:
        name_key = re.sub(r'[^A-Z0-9]', '', p.get("doctor_name", "").upper())
        if name_key:
            prof_map[name_key] = p

    # Group surgeries by specialist doctor
    doctor_groups = {}
    for surg in surgeries:
        espe = surg.get("especialista_nombre", "").strip().upper()
        name_key = re.sub(r'[^A-Z0-9]', '', espe)
        if name_key not in doctor_groups:
            doctor_groups[name_key] = []
        doctor_groups[name_key].append(surg)

    results = []

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            headless=not show_browser,
            slow_mo=100 if show_browser else 0
        )

        for name_key, doc_surgeries in doctor_groups.items():
            doc_name = doc_surgeries[0].get("especialista_nombre", "Profesional")
            log(f"--- Procesando cirugías para especialista: {doc_name} ({len(doc_surgeries)} cirugías) ---")

            prof_cred = prof_map.get(name_key)
            if not prof_cred or not prof_cred.get("sgapi_username") or not prof_cred.get("sgapi_password"):
                err_msg = f"No hay credenciales SGAPI registradas para {doc_name} en la pestaña 'Profesionales SGAPI'."
                log(f"[ERROR] {err_msg}")
                for s in doc_surgeries:
                    results.append({
                        "id": s.get("id"),
                        "status": "error",
                        "error": err_msg
                    })
                continue

            username = prof_cred.get("sgapi_username")
            password = prof_cred.get("sgapi_password")

            context = browser.new_context(viewport={"width": 1366, "height": 850})
            page = context.new_page()

            # Login to SGAPI
            try:
                log(f"Iniciando sesión en SGAPI como '{username}'...")
                page.goto("https://servicios.aoter.com.ar/sgapi/index.html", timeout=30000)
                page.wait_for_timeout(1000)
                page.locator("#j_username").fill(username)
                page.locator("#password").fill(password)
                page.locator("#loginForm").locator('input[type="submit"], button').first.click()
                page.wait_for_timeout(2500)

                # Check if login succeeded o si hay error AJAX
                err_ajax = page.locator("#errorLoginAjaxTexto")
                if err_ajax.is_visible() and err_ajax.text_content().strip():
                    raise Exception(f"Rechazo SGAPI para usuario {username}: {err_ajax.text_content().strip()}")

                if "index.html" in page.url and page.locator("#j_username").is_visible():
                    err_alert = page.locator(".alert-danger, .ui.error.message").text_content() or "Credenciales inválidas"
                    raise Exception(f"Fallo de login en SGAPI para matrícula {username}: {err_alert.strip()}")

                log(f"Sesión iniciada exitosamente para {doc_name}.")
            except Exception as e:
                err_msg = f"Error autenticando en AOTER SGAPI: {str(e)}"
                log(f"[ERROR] {err_msg}")
                for s in doc_surgeries:
                    results.append({
                        "id": s.get("id"),
                        "status": "error",
                        "error": err_msg
                    })
                context.close()
                continue

            # Process each surgery for this doctor
            for s_idx, surg in enumerate(doc_surgeries, start=1):
                pac_nombre = surg.get("paciente_nombre", "Paciente")
                fecha = surg.get("fecha_cirugia", "")
                surg_id = surg.get("id")
                captured_dialogs = []
                def _on_dialog(d):
                    captured_dialogs.append(f"{d.type}: {d.message}")
                    try:
                        d.accept()
                    except Exception:
                        pass
                page.on("dialog", _on_dialog)

                log(f"[{s_idx}/{len(doc_surgeries)}] Cargando tríptico: {pac_nombre} ({fecha})...")

                try:
                    page.goto("https://servicios.aoter.com.ar/sgapi/carga_triptico.html", timeout=30000)
                    page.wait_for_timeout(2000)

                    # 1. Obra Social & Convenio
                    os_target = surg.get("obra_social") or ""
                    log(f"  Configurando Obra Social: '{os_target}'...")
                    page.evaluate('''(target) => {
                        const sel = document.getElementById("os");
                        if (!sel) return;
                        let targetVal = null;
                        const cleanTarget = (target || "").toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
                        const firstWord = cleanTarget.split(" ")[0] || "";
                        for (let i = 0; i < sel.options.length; i++) {
                            const optText = sel.options[i].text.toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
                            if (firstWord && optText.includes(firstWord)) {
                                targetVal = sel.options[i].value;
                                break;
                            }
                        }
                        if (targetVal) {
                            $("#os").dropdown("set selected", targetVal);
                            $("#convenio").dropdown("set selected", targetVal);
                        }
                    }''', os_target)
                    page.wait_for_timeout(1000)

                    # 2. Sanatorio I.T.E.O. (S518)
                    page.evaluate('$("#solicitante").dropdown("set selected", "S518");')
                    page.wait_for_timeout(800)

                    # 3. Ficha NUC / Nro. Siniestro y Horas
                    # En OSER va el NUC (si viene informado); en cualquier otra cobertura va el DNI si no hay NUC
                    is_oser = "OSER" in (os_target or "").upper()
                    nuc = (surg.get("paciente_nuc") or "").strip()
                    if not is_oser and not nuc:
                        nuc = (surg.get("paciente_dni") or "").strip()
                    if nuc:
                        page.locator('#nroNUC').fill(str(nuc))
                        log(f"  Nro. Siniestro/NUC configurado: {nuc}")

                    if fecha:
                        fecha_orden_res = page.evaluate('''(isoDate) => {
                            const parts = isoDate.split("-");
                            const dmy = parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : isoDate;
                            let el = document.querySelector("#fechaOrden, #fecha_orden, #fecha, input[name*='fecha' i][name*='orden' i]");
                            if (!el) {
                                const fields = document.querySelectorAll(".field");
                                for (const f of fields) {
                                    const lbl = f.querySelector("label");
                                    const txt = (lbl ? lbl.innerText : "").toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
                                    if (txt.includes("FECHA DE ORDEN")) {
                                        el = f.querySelector("input");
                                        if (el) break;
                                    }
                                }
                            }
                            if (!el) return { found: false };
                            const val = el.type === "date" ? isoDate : dmy;
                            el.value = val;
                            el.dispatchEvent(new Event("input", { bubbles: true }));
                            el.dispatchEvent(new Event("change", { bubbles: true }));
                            el.dispatchEvent(new Event("blur", { bubbles: true }));
                            if (window.jQuery) {
                                try { window.jQuery(el).trigger("change"); } catch (e) {}
                            }
                            return { found: true, value: val, id: el.id || el.name || "label" };
                        }''', fecha)
                        if fecha_orden_res and fecha_orden_res.get("found"):
                            log(f"  Fecha de Orden configurada: {fecha_orden_res.get('value')} ({fecha_orden_res.get('id')})")
                        else:
                            log("  [Aviso] No se encontró el campo 'Fecha de Orden' en SGAPI.")

                    h_ini = surg.get("hora_inicio", "08:00")
                    h_fin = surg.get("hora_fin", "09:00")
                    page.locator('#horaInicio').fill(h_ini)
                    page.locator('#horaFin').fill(h_fin)
                    page.wait_for_timeout(500)

                    # 4. Paciente (Modal y Selección directa)
                    dni = (surg.get("paciente_dni") or "").strip()
                    pac_nom_target = surg.get("paciente_nombre") or ""
                    pac_fnac_target = surg.get("paciente_fecha_nacimiento") or "1960-01-01"
                    pac_sexo_target = "FEMENINO" if "F" in str(surg.get("paciente_sexo") or "").upper() else "MASCULINO"

                    log(f"  Buscando paciente DNI {dni}...")
                    page.locator('[name="bafiliado"]').click()
                    page.wait_for_timeout(1500)

                    search_inp = page.locator('input[placeholder*="Buscar por nombre o DNI"]')
                    if search_inp.count() > 0 and dni:
                        search_inp.fill(dni)
                        page.locator('button').filter(has_text="Buscar").first.click()
                        page.wait_for_timeout(2000)

                        page.evaluate('''(pData) => {
                            const esNuevo = $("#btnAltaPaciente").is(":visible") || (typeof _modalModo !== "undefined" && _modalModo === "nuevo");
                            if ($("#agregarEntidad").is(":visible") && esNuevo) {
                                $("#nombre").val(pData.nombre);
                                $("#cod_en_OS").val(pData.dni);
                                $("#num_doc").val(pData.dni);
                                $("#fecha_nac").val(pData.fnac);
                                $("#sexo").dropdown("set selected", pData.sexo);
                                if (!$("#tipdoc").val()) {
                                    const $optDNI = $("#tipdoc option").filter(function() {
                                        return $(this).text().trim().replace(/\\./g, "").toUpperCase() === "DNI";
                                    });
                                    if ($optDNI.length) $("#tipdoc").dropdown("set selected", $optDNI.val());
                                }
                                if (!$("#cod_convenio").val() || $("#cod_convenio").val() === "-1") {
                                    const convVal = $("#convenio").val();
                                    if (convVal && convVal !== "-1") $("#cod_convenio").dropdown("set selected", convVal);
                                }
                                if (typeof guardarNuevoPaciente === "function") {
                                    guardarNuevoPaciente();
                                } else {
                                    $("#btnAltaPaciente").click();
                                }
                            } else {
                                if (!($("#cod_en_OS").val() || "").trim() && pData.dni) {
                                    $("#cod_en_OS").val(pData.dni).trigger("input").trigger("change");
                                    if (typeof guardarCambiosPaciente === "function") {
                                        guardarCambiosPaciente();
                                    } else if (typeof _confirmarUsarPaciente === "function") {
                                        _confirmarUsarPaciente();
                                    }
                                } else if (typeof _confirmarUsarPaciente === "function") {
                                    _confirmarUsarPaciente();
                                } else if (typeof usarPacienteExistente === "function") {
                                    usarPacienteExistente();
                                }
                            }
                        }''', {"nombre": pac_nom_target, "dni": dni, "fnac": pac_fnac_target, "sexo": pac_sexo_target})
                        page.wait_for_timeout(1500)
                        page.evaluate('''() => {
                            if (!($("#afiliado").val() || "").trim() && $("#agregarEntidad").is(":visible")) {
                                if (typeof _confirmarUsarPaciente === "function") _confirmarUsarPaciente();
                                else if (typeof usarPacienteExistente === "function") usarPacienteExistente();
                            }
                        }''')
                        try:
                            page.wait_for_function('() => ($("#afiliado").val() || "").trim() !== ""', timeout=10000)
                        except Exception:
                            err_pac = page.evaluate('''() => {
                                const msg = ($("#avisoBusqueda_texto").text() || "").trim();
                                const alerts = Array.from(document.querySelectorAll(".alertify-notifier .ajs-message"))
                                    .map(el => (el.innerText || "").trim()).filter(Boolean).join(" | ");
                                return [alerts, msg].filter(Boolean).join(" — ");
                            }''')
                            raise RuntimeError(f"No se pudo crear/seleccionar el paciente DNI {dni} en SGAPI ({err_pac or 'afiliado vacío'})")

                    # Calcular edad del paciente en años
                    edad_anios = 50
                    fnac_raw = (surg.get("paciente_fecha_nacimiento") or "").strip()
                    fcir_raw = (surg.get("fecha_cirugia") or "").strip()
                    if fnac_raw:
                        try:
                            fnac_dt = datetime.strptime(fnac_raw[:10], "%Y-%m-%d").date() if "-" in fnac_raw[:10] else datetime.strptime(fnac_raw[:10], "%d/%m/%Y").date()
                            ref_dt = datetime.now().date()
                            if fcir_raw:
                                try:
                                    ref_dt = datetime.strptime(fcir_raw[:10], "%Y-%m-%d").date() if "-" in fcir_raw[:10] else datetime.strptime(fcir_raw[:10], "%d/%m/%Y").date()
                                except Exception:
                                    pass
                            calc_age = ref_dt.year - fnac_dt.year - ((ref_dt.month, ref_dt.day) < (fnac_dt.month, fnac_dt.day))
                            if 0 <= calc_age <= 120:
                                edad_anios = calc_age
                        except Exception:
                            pass

                    # Completar input de edad si SGAPI lo muestra ("Sin fecha de nacimiento: ingrese la edad en años.")
                    age_input = page.locator('input[placeholder*="Años" i], input[placeholder*="Anos" i], input#edadPaciente, input[id*="edad" i], input[name*="edad" i]').first
                    if age_input.count() > 0 and age_input.is_visible():
                        cur_val = (age_input.input_value() or "").strip()
                        if not cur_val:
                            age_input.fill(str(edad_anios))
                            age_input.dispatch_event("change")
                            age_input.blur()
                            log(f"  Edad del paciente completada automáticamente: {edad_anios} años.")

                    # Asegurar campos requeridos de afiliado y edad en cabecera
                    page.evaluate('''(pData) => {
                        if ($("#nroAfiliado").text() === "-" || !$("#nroAfiliado").text()) $("#nroAfiliado").text(pData.dni || "0");
                        if ($("#edadPaciente").length && !$("#edadPaciente").is("input")) {
                            if ($("#edadPaciente").text() === "-" || !$("#edadPaciente").text()) $("#edadPaciente").text(pData.edad + " años");
                        }
                        if ($("#afiliadoText").val() === "") $("#afiliadoText").val(pData.nombre);
                        if ($("#afiliado").val() && $("#agregarEntidad").is(":visible")) $("#agregarEntidad").modal("hide");
                    }''', {"dni": dni, "nombre": pac_nom_target, "edad": edad_anios})

                    # 5. Diagnóstico y Tratamiento
                    diag = surg.get("diagnostico") or "PROCEDIMIENTO QUIRURGICO"
                    trat = surg.get("tratamiento") or "TRATAMIENTO QUIRURGICO"
                    page.locator('#diagnosticoText').fill(diag)
                    page.locator('#tratamientoText').fill(trat)
                    page.wait_for_timeout(500)

                    # 6. Prestaciones AOTER y Recargos por porcentaje
                    prestaciones_raw = surg.get("prestaciones", [])
                    if not prestaciones_raw and surg.get("codigo_aoter"):
                        prestaciones_raw = [{"codigo": surg.get("codigo_aoter")}]

                    # Desduplicar por código manteniendo el mayor recargo/motivo (por si vienen de un relevamiento previo)
                    prestaciones = []
                    _seen_cods = {}
                    for _p in prestaciones_raw:
                        _c = str(_p.get("codigo") or "").strip()
                        if not _c:
                            continue
                        _pct = int(_p.get("porcentaje_especialista") or 100)
                        _rec = int(_p.get("recargo") or (_pct if _pct in (5, 20, 25, 30) else 0))
                        _mot = (_p.get("motivo_recargo") or "").strip()
                        if _c in _seen_cods:
                            _prev = _seen_cods[_c]
                            if _rec > int(_prev.get("recargo") or 0):
                                _prev["recargo"] = _rec
                            if _mot and not _prev.get("motivo_recargo"):
                                _prev["motivo_recargo"] = _mot
                        else:
                            _item = dict(_p)
                            _item["recargo"] = _rec
                            if _mot:
                                _item["motivo_recargo"] = _mot
                            _seen_cods[_c] = _item
                            prestaciones.append(_item)

                    log(f"  Cargando {len(prestaciones)} línea(s) de prestación en SGAPI...")
                    motivos_por_pct = {
                        5: "IDI",
                        20: "Urgencia/Edad",
                        25: "IDI más Urgencia/Edad",
                    }
                    for p_idx, prest in enumerate(prestaciones):
                        raw_cod = prest.get("codigo")
                        cod = convert_code_for_obra_social(raw_cod, os_target)
                        pct = int(prest.get("porcentaje_especialista") or 100)
                        recargo_val = int(prest.get("recargo") or (pct if pct in (5, 20, 25, 30) else 0))
                        motivo_recargo = (prest.get("motivo_recargo") or motivos_por_pct.get(recargo_val, "")).strip()
                        if not cod:
                            continue

                        conv_info = f" (convertido desde {raw_cod})" if str(raw_cod or "").strip().upper() != cod else ""
                        log(f"    [{p_idx + 1}/{len(prestaciones)}] Ingresando código {cod}{conv_info}" + (f" (Recargo {recargo_val}% - {motivo_recargo})..." if recargo_val else "..."))
                        cod_elem = page.locator('#codPrestacion')
                        cod_elem.wait_for(state="visible", timeout=10000)
                        cod_elem.fill(str(cod))
                        page.wait_for_timeout(400)
                        cod_elem.press('Enter')
                        page.wait_for_timeout(2500)

                        # Si tiene recargo (> 0), completar PRecargo{p_idx} y Motivo de Recargo (PPorc{p_idx}_*)
                        if recargo_val > 0:
                            page.evaluate('''(data) => {
                                const recInp = document.getElementById("PRecargo" + data.idx);
                                if (recInp) {
                                    recInp.value = String(data.recargo);
                                    recInp.dispatchEvent(new Event("input", { bubbles: true }));
                                    recInp.dispatchEvent(new Event("change", { bubbles: true }));
                                }
                                if (data.motivo) {
                                    const motivoInps = document.querySelectorAll("[id^='PPorc" + data.idx + "_']");
                                    motivoInps.forEach(inp => {
                                        inp.value = data.motivo;
                                        inp.dispatchEvent(new Event("input", { bubbles: true }));
                                        inp.dispatchEvent(new Event("change", { bubbles: true }));
                                    });
                                }
                            }''', {"idx": p_idx, "recargo": recargo_val, "motivo": motivo_recargo})
                            page.wait_for_timeout(500)

                    # 6.b Asignar Efectores Ayudantes en todas las líneas de la tabla
                    ayu1_mat = str(surg.get("ayudante_1_matricula") or "").strip()
                    ayu1_nom = str(surg.get("ayudante_1_nombre") or "").strip()
                    ayu2_mat = str(surg.get("ayudante_2_matricula") or "").strip()
                    ayu2_nom = str(surg.get("ayudante_2_nombre") or "").strip()
                    if ayu1_mat or ayu1_nom or ayu2_mat or ayu2_nom:
                        log(f"  Asignando ayudantes: Ayu 1={ayu1_mat or ayu1_nom} ({ayu1_nom}), Ayu 2={ayu2_mat or ayu2_nom} ({ayu2_nom})...")
                        ayu_res = page.evaluate('''(data) => {
                            const norm = (s) => (s || "")
                                .toUpperCase()
                                .normalize("NFD")
                                .replace(/[\\u0300-\\u036f]/g, "")
                                .replace(/[^A-Z0-9\\s]/g, " ")
                                .replace(/\\s+/g, " ")
                                .trim();

                            const assignEfector = (suffix, mat, nom) => {
                                const els = Array.from(document.querySelectorAll("[id^='PEfector'][id$='" + suffix + "']"));
                                let assigned = 0;
                                const cleanMat = String(mat || "").trim();
                                const cleanMatNoZero = cleanMat.replace(/^0+/, "");
                                const nomTokens = norm(nom).split(" ").filter(t => t.length >= 3);

                                els.forEach(el => {
                                    const sel = el.tagName === "SELECT" ? el : el.querySelector("select");
                                    const dd = el.closest(".ui.dropdown") || el;
                                    let matchedVal = "";

                                    if (sel && sel.options) {
                                        const opts = Array.from(sel.options);
                                        if (cleanMat) {
                                            const byMat = opts.find(o => {
                                                const v = String(o.value || "").trim();
                                                const t = String(o.text || "").trim();
                                                return v === cleanMat || (cleanMatNoZero && v.replace(/^0+/, "") === cleanMatNoZero) || t.includes(cleanMat);
                                            });
                                            if (byMat) matchedVal = byMat.value;
                                        }
                                        if (!matchedVal && nomTokens.length > 0) {
                                            const byNom = opts.find(o => {
                                                const tNorm = norm(o.text);
                                                return nomTokens.every(tok => tNorm.includes(tok));
                                            }) || (nomTokens.length >= 2 ? opts.find(o => {
                                                const tNorm = norm(o.text);
                                                return tNorm.includes(nomTokens[0]) && tNorm.includes(nomTokens[1]);
                                            }) : null);
                                            if (byNom) matchedVal = byNom.value;
                                        }
                                    }

                                    if (!matchedVal && dd) {
                                        const items = Array.from(dd.querySelectorAll(".menu .item"));
                                        if (cleanMat) {
                                            const byMat = items.find(it => {
                                                const v = String(it.getAttribute("data-value") || "").trim();
                                                const t = String(it.textContent || "").trim();
                                                return v === cleanMat || (cleanMatNoZero && v.replace(/^0+/, "") === cleanMatNoZero) || t.includes(cleanMat);
                                            });
                                            if (byMat) matchedVal = byMat.getAttribute("data-value") || "";
                                        }
                                        if (!matchedVal && nomTokens.length > 0) {
                                            const byNom = items.find(it => {
                                                const tNorm = norm(it.textContent);
                                                return nomTokens.every(tok => tNorm.includes(tok));
                                            }) || (nomTokens.length >= 2 ? items.find(it => {
                                                const tNorm = norm(it.textContent);
                                                return tNorm.includes(nomTokens[0]) && tNorm.includes(nomTokens[1]);
                                            }) : null);
                                            if (byNom) matchedVal = byNom.getAttribute("data-value") || "";
                                        }
                                    }

                                    if (matchedVal) {
                                        if (typeof $ !== "undefined" && dd) {
                                            $(dd).dropdown("set selected", String(matchedVal));
                                        }
                                        if (sel) {
                                            sel.value = String(matchedVal);
                                            sel.dispatchEvent(new Event("change", { bubbles: true }));
                                        }
                                        assigned++;
                                    }
                                });
                                return { assigned, total: els.length };
                            };

                            const r1 = (data.ayu1_mat || data.ayu1_nom) ? assignEfector("_2", data.ayu1_mat, data.ayu1_nom) : { assigned: 0, total: 0 };
                            const r2 = (data.ayu2_mat || data.ayu2_nom) ? assignEfector("_3", data.ayu2_mat, data.ayu2_nom) : { assigned: 0, total: 0 };
                            return { r1, r2 };
                        }''', {"ayu1_mat": ayu1_mat, "ayu1_nom": ayu1_nom, "ayu2_mat": ayu2_mat, "ayu2_nom": ayu2_nom})
                        log(f"  Resultado ayudantes -> Ayu 1: {ayu_res.get('r1')}, Ayu 2: {ayu_res.get('r2')}")
                        page.wait_for_timeout(800)

                    # 7. Protocolo Operatorio (con constancia de Anestesista si existe)
                    proto = surg.get("protocolo_operatorio") or ""
                    anes_nom = surg.get("anestesista_nombre")
                    anes_mat = surg.get("anestesista_matricula")
                    tipo_anes = surg.get("tipo_anestesia")
                    if anes_nom and "ANESTESISTA" not in proto.upper():
                        anes_header = f"ANESTESIA: {tipo_anes or 'Raquídea'} | ANESTESISTA: Dr. {anes_nom} (Mat. {anes_mat})\n\n"
                        proto = anes_header + proto

                    if proto:
                        try:
                            # Intento 1: selector estándar
                            proto_el = page.locator('#protocoloOperatorioText, textarea[name*="protocolo" i], textarea[id*="protocolo" i]')
                            if proto_el.count() > 0 and proto_el.first.is_visible():
                                proto_el.first.fill(proto)
                            else:
                                # Intento 2: asignación directa vía evaluate en cualquier textarea del formulario
                                page.evaluate('''(txt) => {
                                    const el = document.querySelector("#protocoloOperatorioText") ||
                                               document.querySelector("textarea[name*='protocolo' i]") ||
                                               document.querySelector("textarea[id*='protocolo' i]") ||
                                               document.querySelectorAll("textarea")[1] ||
                                               document.querySelector("textarea");
                                    if (el) {
                                        el.value = txt;
                                        el.dispatchEvent(new Event("input", { bubbles: true }));
                                        el.dispatchEvent(new Event("change", { bubbles: true }));
                                    }
                                }''', proto)
                        except Exception as e_proto:
                            log(f"  [Aviso Protocolo] No se pudo escribir en textarea por selector: {e_proto}")
                    page.wait_for_timeout(800)

                    # 8. Adjuntos (si los hay)
                    adjuntos = surg.get("adjuntos", [])
                    file_paths = [a.get("path") for a in adjuntos if a.get("path") and os.path.exists(a.get("path"))]
                    if file_paths:
                        abrir_btn = page.locator('#abrirAdjuntos')
                        if abrir_btn.count() > 0 and abrir_btn.first.is_visible():
                            abrir_btn.first.click()
                            page.wait_for_timeout(300)

                        file_input = page.locator('#amFileInput')
                        if file_input.count() == 0:
                            file_input = page.locator('input[type="file"]')

                        if file_input.count() > 0:
                            file_input.first.set_input_files(file_paths)
                            try:
                                page.wait_for_function(
                                    "() => { const b = document.querySelector('#amBtnGuardar'); return b && !b.disabled; }",
                                    timeout=5000,
                                )
                            except Exception:
                                pass

                            btn_guardar = page.locator('#amBtnGuardar')
                            if btn_guardar.count() > 0 and btn_guardar.first.is_enabled():
                                btn_guardar.first.click()
                                page.wait_for_timeout(600)

                            saved_count = page.evaluate('''() => {
                                if (window.AdjuntosTriptico && typeof window.AdjuntosTriptico.getFiles === "function") {
                                    return window.AdjuntosTriptico.getFiles().length;
                                }
                                const badge = document.querySelector('#adjBadge');
                                return badge ? (parseInt(badge.innerText || '0', 10) || 0) : 0;
                            }''')

                            if saved_count > 0:
                                log(f"  {saved_count} archivo(s) adjunto(s) cargado(s) y guardado(s) en SGAPI.")
                            else:
                                err_detail = page.evaluate('''() => {
                                    const fl = document.querySelector('#amFileList');
                                    const txt = fl ? (fl.innerText || '').trim() : '';
                                    const closeBtn = document.querySelector('#amClose');
                                    const overlay = document.querySelector('#amOverlay');
                                    if (overlay && overlay.classList.contains('show') && closeBtn) closeBtn.click();
                                    return txt;
                                }''')
                                log(f"  [ERROR] No se pudieron guardar los adjuntos en SGAPI (contador=0). Detalle: {err_detail or 'sin detalle'}")
                        else:
                            log("  [ERROR] No se encontró input[type='file'] para cargar adjuntos.")

                    # 9. Guardar y Continuar a Vista Previa
                    log("  Abriendo vista previa del tríptico...")
                    page.locator('#botonContinuar').click()

                    # Polling breve para detectar vista previa o cartel de advertencia de ayudantía sin efector
                    for _ in range(10):
                        page.wait_for_timeout(500)
                        if page.locator('#modalVistaPreviaTriptico').is_visible():
                            break
                        handled_warning = page.evaluate('''() => {
                            const candidates = Array.from(document.querySelectorAll("#modalAyudantiaSinEfector, .ui.modal.visible, .ui.dimmer.visible .ui.modal, .modal.visible, .swal2-container"));
                            for (const m of candidates) {
                                const st = window.getComputedStyle(m);
                                if (st.display === "none" || st.visibility === "hidden") continue;
                                const txt = (m.innerText || "").toLowerCase();
                                if (txt.includes("ayudant")) {
                                    const btns = Array.from(m.querySelectorAll(".button, button, a.button, .ui.green.button, .ui.positive.button"));
                                    const okBtn = btns.find(b => /continuar|aceptar/i.test((b.innerText || "").trim()));
                                    if (okBtn) {
                                        okBtn.click();
                                        return true;
                                    }
                                }
                            }
                            return false;
                        }''')
                        if handled_warning:
                            log("  Advertencia de ayudantes detectada; confirmando 'Continuar'...")
                            page.wait_for_timeout(1500)
                            break

                    # 10. Confirmación Final
                    modal_vp = page.locator('#modalVistaPreviaTriptico')
                    try:
                        modal_vp.wait_for(state="visible", timeout=8000)
                    except Exception:
                        err_txt = page.evaluate('''() => {
                            const sels = ['.alertify-notifier .ajs-message', '.ui.error.message', '.ui.modal.visible', '.alert', '#mensajesError', '.error.message', '.ui.pointing.red.label', '.ui.red.basic.label'];
                            const msgs = [];
                            for (const s of sels) {
                                document.querySelectorAll(s).forEach(el => {
                                    const st = window.getComputedStyle(el);
                                    if (st.display !== 'none' && st.visibility !== 'hidden' && el.offsetParent !== null) {
                                        const t = (el.innerText || '').trim();
                                        if (t) msgs.push(t);
                                    }
                                });
                            }
                            const errFields = [];
                            document.querySelectorAll('.field.error').forEach(f => {
                                const lbl = f.querySelector('label');
                                const inp = f.querySelector('input, select, textarea');
                                const name = (lbl ? lbl.innerText : '') || (inp ? (inp.id || inp.name) : '');
                                if (name.trim()) errFields.push(name.trim());
                            });
                            if (errFields.length) msgs.push('Campos en rojo: ' + errFields.join(', '));
                            const osSel = document.getElementById('os');
                            const convSel = document.getElementById('convenio');
                            const fOrd = document.getElementById('fechaOrden');
                            const prestRows = document.querySelectorAll("[id^='PRecargo']").length;
                            const osVal = osSel ? (osSel.options[osSel.selectedIndex]?.text || osSel.value || '') : 'N/A';
                            const convVal = convSel ? (convSel.options[convSel.selectedIndex]?.text || convSel.value || '') : 'N/A';
                            const fOrdVal = fOrd ? fOrd.value : 'N/A';
                            msgs.push(`Estado[OS=${osVal} | Conv=${convVal} | FechaOrden=${fOrdVal} | Prestaciones=${prestRows}]`);
                            return msgs.join(' | ');
                        }''')
                        if captured_dialogs:
                            err_txt = f"Dialogs: {' ; '.join(captured_dialogs)} | {err_txt}"
                        if payload.get("debug_screenshot_path"):
                            try:
                                page.screenshot(path=payload["debug_screenshot_path"], full_page=True)
                            except Exception:
                                pass
                        detail = f" Detalle: {err_txt}" if err_txt else ""
                        if show_browser and payload.get("pause_on_error"):
                            log("  [PAUSA] Ventana detenida en la pantalla de error. Cerrá el navegador cuando termines de inspeccionar.")
                            try:
                                page.wait_for_event("close", timeout=300000)
                            except Exception:
                                pass
                        raise RuntimeError(f"SGAPI no abrió la vista previa del tríptico.{detail}")

                    orden_aoter = ""
                    if not dry_run:
                        confirmar_btn = page.locator('#modalVistaPreviaTriptico .button.approve, #modalVistaPreviaTriptico .button:has-text("Confirmar"), #modalVistaPreviaTriptico button:has-text("Confirmar")')
                        if confirmar_btn.count() > 0:
                            confirmar_btn.first.click()
                            page.wait_for_timeout(3500)

                            body_txt = page.locator('body').text_content() or ""
                            match_ord = re.search(r'orden\s*(?:nro|n°|#)?\s*[:\s]*(\d+)', body_txt, re.IGNORECASE)
                            if match_ord:
                                orden_aoter = match_ord.group(1)

                        log(f"  Tríptico de {pac_nombre} guardado y confirmado exitosamente en AOTER SGAPI.")
                    else:
                        log("  [MODO PRUEBA] Vista previa desplegada en pantalla exitosamente.")
                        log("  [ALERTA DE SEGURIDAD] Manteniendo ventana abierta durante 20 segundos para verificación visual (NO se confirma ni guarda)...")
                        if show_browser:
                            time.sleep(20)
                        log("  [MODO PRUEBA] Cerrando modal con 'Volver' sin guardar cambios.")
                        volver_btn = page.locator('#modalVistaPreviaTriptico button, #modalVistaPreviaTriptico .button, #modalVistaPreviaTriptico a').filter(has_text="Volver")
                        closed = False
                        if volver_btn.count() > 0 and volver_btn.first.is_visible():
                            try:
                                volver_btn.first.click(timeout=5000)
                                closed = True
                            except Exception:
                                closed = False
                        if not closed:
                            page.evaluate('() => { if (window.$) $("#modalVistaPreviaTriptico").modal("hide"); }')
                        page.wait_for_timeout(1000)

                    results.append({
                        "id": surg_id,
                        "status": "synced",
                        "orden_triptico_aoter": orden_aoter or f"SGAPI-{int(time.time())}"
                    })

                except Exception as e:
                    err_msg = f"Error durante la carga en SGAPI: {str(e)}"
                    log(f"[ERROR] {err_msg}")
                    results.append({
                        "id": surg_id,
                        "status": "error",
                        "error": err_msg
                    })

            context.close()

        browser.close()

    log(f"Transferencia finalizada. Resultados procesados: {len(results)}")
    return {"success": True, "results": results}

def check_aoter_existing_tripticos(payload):
    """
    Ingresa al portal SGAPI con las credenciales de cada profesional involucrado,
    accede a 'Listar Trípticos' (listar_tripticos.html) y extrae las órdenes cargadas
    en el rango de fechas solicitado para detectar cirugías ya cargadas.
    """
    from playwright.sync_api import sync_playwright

    professionals = payload.get("professionals", [])
    desde = payload.get("desde") or ""
    hasta = payload.get("hasta") or ""
    show_browser = bool(payload.get("show_browser", False))

    if not professionals:
        return {"success": True, "tripticos_existentes": []}

    log(f"Verificando trípticos ya cargados en AOTER SGAPI ({len(professionals)} profesionales configurados)...")

    # Formato AOTER de fechas: DD/MM/AAAA
    desde_fmt = ""
    hasta_fmt = ""
    if desde and len(desde) >= 10:
        p = desde[:10].split("-")
        if len(p) == 3:
            desde_fmt = f"{p[2]}/{p[1]}/{p[0]}"
    if hasta and len(hasta) >= 10:
        p = hasta[:10].split("-")
        if len(p) == 3:
            try:
                hasta_dt = datetime.strptime(hasta[:10], "%Y-%m-%d").date()
                today_dt = datetime.now().date()
                effective_hasta = today_dt if hasta_dt < today_dt else hasta_dt
                hasta_fmt = effective_hasta.strftime("%d/%m/%Y")
            except Exception:
                hasta_fmt = f"{p[2]}/{p[1]}/{p[0]}"

    existing_orders = []
    logged_diag = False

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            headless=not show_browser,
            slow_mo=50 if show_browser else 0
        )

        for prof in professionals:
            user = prof.get("sgapi_username")
            pwd = prof.get("sgapi_password")
            doc_name = prof.get("doctor_name", "Médico")
            if not user or not pwd:
                continue

            context = browser.new_context(viewport={"width": 1366, "height": 850})
            page = context.new_page()

            try:
                log(f"  Consultando historial de trípticos en AOTER para Dr(a). {doc_name} ({user})...")
                page.goto("https://servicios.aoter.com.ar/sgapi/index.html", timeout=25000)
                page.wait_for_timeout(800)
                page.locator("#j_username").fill(user)
                page.locator("#password").fill(pwd)
                page.locator("#loginForm").locator('input[type="submit"], button').first.click()
                page.wait_for_timeout(2000)

                # Verificar si login falló
                err_ajax = page.locator("#errorLoginAjaxTexto")
                if err_ajax.is_visible() and err_ajax.text_content().strip():
                    log(f"  [Aviso] No se pudo autenticar usuario AOTER {user}: {err_ajax.text_content().strip()}")
                    context.close()
                    continue

                if "index.html" in page.url and page.locator("#j_username").is_visible():
                    log(f"  [Aviso] Login rechazado para usuario {user} en AOTER.")
                    context.close()
                    continue

                # Navegar directo a Listar Trípticos (URL confirmada en SGAPI)
                page.goto("https://servicios.aoter.com.ar/sgapi/listar_triptico.html", timeout=25000)
                try:
                    page.wait_for_load_state("networkidle", timeout=8000)
                except Exception:
                    pass
                page.wait_for_timeout(1500)

                # Ajustar rango de fechas si existen campos desde/hasta
                if desde_fmt and hasta_fmt:
                    try:
                        page.evaluate('''(fechas) => {
                            const inps = document.querySelectorAll("input[type='text'], input[placeholder*='dd/mm' i]");
                            // Tratar de asignar fechas
                            const dInp = document.querySelector("#fdesde, input[name*='desde' i]") || inps[0];
                            const hInp = document.querySelector("#fhasta, input[name*='hasta' i]") || inps[1];
                            if (dInp) {
                                dInp.value = fechas.d;
                                dInp.dispatchEvent(new Event("change", { bubbles: true }));
                            }
                            if (hInp) {
                                hInp.value = fechas.h;
                                hInp.dispatchEvent(new Event("change", { bubbles: true }));
                            }
                            const candidates = Array.from(document.querySelectorAll("button, input[type='submit'], input[type='button'], a.btn"));
                            const btn = candidates.find(el => {
                                const txt = (el.innerText || el.value || "").toLowerCase();
                                return txt.includes("buscar") || txt.includes("filtrar");
                            });
                            if (btn) btn.click();
                        }''', {"d": desde_fmt, "h": hasta_fmt})
                        try:
                            page.wait_for_load_state("networkidle", timeout=8000)
                        except Exception:
                            pass
                        page.wait_for_timeout(2500)
                    except Exception as e_f:
                        log(f"  [Aviso] Error ajustando filtro de fechas en AOTER: {e_f}")

                # Extraer filas de todas las páginas de la tabla de Trípticos Ingresados
                rows_data = []
                seen_keys = set()
                prev_first_sig = None

                for _page_num in range(20):
                    page_rows = page.evaluate('''() => {
                        const results = [];
                        const trs = document.querySelectorAll("table tbody tr");
                        trs.forEach(tr => {
                            const tds = tr.querySelectorAll("td");
                            if (tds.length >= 5) {
                                const nucText = tds[0]?.innerText?.trim() || "";
                                const fText = tds[1]?.innerText?.trim() || "";
                                const pText = tds[2]?.innerText?.trim() || "";
                                const osText = tds[3]?.innerText?.trim() || "";
                                const estText = tds[4]?.innerText?.trim() || "";
                                // Ignorar filas de tablas contenedoras validando que tds[1] sea fecha
                                if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(fText) && !/^\\d{2}\\/\\d{2}\\/\\d{4}$/.test(fText)) {
                                    return;
                                }
                                const links = Array.from(tr.querySelectorAll("a, button")).map(a => a.getAttribute("href") || a.getAttribute("onclick") || "").join(" ");
                                results.push({
                                    nuc: nucText,
                                    fecha: fText,
                                    paciente: pText,
                                    obra_social: osText,
                                    estado: estText,
                                    extra: links
                                });
                            }
                        });
                        return results;
                    }''')

                    if not page_rows:
                        break

                    first_sig = f"{page_rows[0].get('nuc')}|{page_rows[0].get('fecha')}|{page_rows[0].get('paciente')}"
                    if first_sig == prev_first_sig:
                        break
                    prev_first_sig = first_sig

                    for r in page_rows:
                        r_key = f"{r.get('nuc')}|{r.get('fecha')}|{r.get('paciente')}"
                        if r_key not in seen_keys:
                            seen_keys.add(r_key)
                            rows_data.append(r)

                    clicked_next = page.evaluate('''() => {
                        const els = Array.from(document.querySelectorAll("a, button, li"));
                        const nextBtn = els.find(el => {
                            const txt = (el.innerText || el.textContent || "").trim().toLowerCase();
                            if (txt !== "siguiente" && txt !== "next") return false;
                            const cls = (el.className || "").toLowerCase();
                            const parentCls = (el.parentElement?.className || "").toLowerCase();
                            return !cls.includes("disabled") && !parentCls.includes("disabled") && !el.disabled;
                        });
                        if (nextBtn) {
                            nextBtn.click();
                            return true;
                        }
                        return false;
                    }''')
                    if not clicked_next:
                        break
                    page.wait_for_timeout(700)

                log(f"  -> {len(rows_data)} tríptico(s) registrado(s) en AOTER para Dr(a). {doc_name}.")
                for rd in rows_data:
                    existing_orders.append({
                        "doctor_name": doc_name,
                        "matricula": prof.get("matricula", ""),
                        "nuc": rd.get("nuc", ""),
                        "fecha": rd.get("fecha"),
                        "paciente": rd.get("paciente"),
                        "obra_social": rd.get("obra_social"),
                        "estado": rd.get("estado"),
                        "raw_info": rd.get("extra")
                    })

            except Exception as e_doc:
                log(f"  [Aviso] Error al consultar historial AOTER de {doc_name}: {e_doc}")
            finally:
                context.close()

        browser.close()

    log(f"Total trípticos existentes verificados en AOTER: {len(existing_orders)}")
    return {"success": True, "tripticos_existentes": existing_orders}

def main():
    if len(sys.argv) < 2:
        print("Uso: python tripticos_scraper.py <payload.json>")
        sys.exit(1)

    payload_file = sys.argv[1]
    if not os.path.exists(payload_file):
        print(f"Archivo no encontrado: {payload_file}")
        sys.exit(1)

    with open(payload_file, "r", encoding="utf-8-sig") as f:
        payload = json.load(f)

    action = payload.get("action", "relevar")

    if action == "relevar":
        res = relevar_cirugias(payload)
    elif action == "transfer_aoter":
        res = transfer_aoter(payload)
    elif action == "check_existing_aoter":
        res = check_aoter_existing_tripticos(payload)
    else:
        res = {"success": False, "error": f"Acción desconocida: {action}"}

    print("===TRIPTICOS_RESULT_START===", flush=True)
    print(json.dumps(res, ensure_ascii=False), flush=True)
    print("===TRIPTICOS_RESULT_END===", flush=True)

if __name__ == "__main__":
    main()
