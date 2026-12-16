#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Globalapp Scraper & Sync Engine for ITEO Panel de Cirugías.
Handles:
- Stage 1 (START): Creates surgery in https://er.globalapp.ar/ when surgery starts in Live Monitor.
- Stage 2 (FINISH / UPDATE): Finds existing surgery in Globalapp (or creates it if missing) and syncs:
  - Start Time (HCC) & End Time (HFC)
  - Modalidad (Int / Amb)
  - Tipo de Anestesia
  - Anatomía Patológica checkbox (checked if text present, unchecked if empty)
  - Professionals in strict role order:
    1. Espe. (Surgeon)
    2. Anes. (Anesthesiologist - or skipped via explicit role selector #vs6__combobox if absent)
    3. Ayu. 1 (First Assistant)
    4. Ayu 2 (Second Assistant)
"""

import sys
import os
import re
import json
import time
import random
import difflib
import unicodedata
import hashlib
import base64
import socket
from datetime import datetime, timezone
from playwright.sync_api import sync_playwright

_RUN_LOG_PATH = None
_CONNECTIONS_LOG_PATH = None
_RUN_LOG_LINES = []


def _resolve_writable_dir(folder_name: str) -> str:
    """Returns a writable directory next to the script, falling back to %APPDATA%/PanelCirugias_ITEO."""
    primary = os.path.join(os.path.dirname(os.path.abspath(__file__)), folder_name)
    try:
        os.makedirs(primary, exist_ok=True)
        probe = os.path.join(primary, ".write_test")
        with open(probe, "w", encoding="utf-8") as f:
            f.write("ok")
        os.remove(probe)
        return primary
    except Exception:
        base = os.environ.get("APPDATA") or os.path.expanduser("~")
        fallback = os.path.join(base, "PanelCirugias_ITEO", folder_name)
        os.makedirs(fallback, exist_ok=True)
        return fallback


def _init_run_log(payload: dict) -> str:
    """Initializes a per-trigger log file and appends a start entry to the daily connections log."""
    global _RUN_LOG_PATH, _CONNECTIONS_LOG_PATH, _RUN_LOG_LINES
    _RUN_LOG_LINES = []
    logs_dir = _resolve_writable_dir("globalapp_logs")
    now = datetime.now()
    ts = now.strftime("%Y%m%d_%H%M%S")
    day = now.strftime("%Y-%m-%d")
    dni = re.sub(r"[^a-zA-Z0-9_-]+", "", str((payload or {}).get("patientDni", "sin_dni")).strip()) or "sin_dni"
    action = re.sub(r"[^a-zA-Z0-9_-]+", "_", str((payload or {}).get("action", "sync")).strip()) or "sync"

    _RUN_LOG_PATH = os.path.join(logs_dir, f"run_{ts}_{dni}_{action}.log")
    _CONNECTIONS_LOG_PATH = os.path.join(logs_dir, f"connections_{day}.log")

    safe_payload = {k: v for k, v in (payload or {}).items() if "password" not in k.lower()}
    try:
        with open(_RUN_LOG_PATH, "w", encoding="utf-8") as f:
            f.write(f"=== GlobalApp Run Start: {now.isoformat()} ===\n")
            f.write(f"Action: {action} | DNI: {dni} | Patient: {(payload or {}).get('patientName', '')}\n")
            f.write(f"Payload: {json.dumps(safe_payload, ensure_ascii=False)}\n\n")
    except Exception:
        _RUN_LOG_PATH = None

    try:
        with open(_CONNECTIONS_LOG_PATH, "a", encoding="utf-8") as cf:
            cf.write(f"[{now.strftime('%H:%M:%S')}] START action={action} dni={dni} patient=\"{(payload or {}).get('patientName', '')}\" run_log={os.path.basename(_RUN_LOG_PATH or '-')}\n")
    except Exception:
        pass

    return _RUN_LOG_PATH


def _finalize_run_log(result: dict, duration_ms: int, diagnostics: dict = None):
    """Appends the final result and network/console summary to both the per-run log and daily connections log."""
    now = datetime.now()
    if isinstance(result, dict):
        result["log_lines"] = list(_RUN_LOG_LINES)
        if diagnostics and (diagnostics.get("network_errors") or diagnostics.get("console_errors")):
            result["diagnostics"] = {
                "network_errors": (diagnostics.get("network_errors") or [])[:20],
                "console_errors": (diagnostics.get("console_errors") or [])[:20],
            }
    if _RUN_LOG_PATH:
        try:
            with open(_RUN_LOG_PATH, "a", encoding="utf-8") as f:
                f.write(f"\n=== GlobalApp Run End: {now.isoformat()} ({duration_ms} ms) ===\n")
                f.write(f"Result: {json.dumps(result, ensure_ascii=False)}\n")
                if diagnostics:
                    if diagnostics.get("network_errors"):
                        f.write("Network errors:\n" + "\n".join(diagnostics["network_errors"]) + "\n")
                    if diagnostics.get("console_errors"):
                        f.write("Console errors:\n" + "\n".join(diagnostics["console_errors"]) + "\n")
        except Exception:
            pass

    if _CONNECTIONS_LOG_PATH:
        try:
            status = "OK" if result.get("success") else "ERROR"
            detail = result.get("mode") or result.get("error", "")
            if result.get("alreadyExisted"):
                detail = f"{detail} (alreadyExisted=True)"
            elif result.get("created"):
                detail = f"{detail} (created=True)"
            elif result.get("deleted"):
                detail = f"{detail} (deleted=True)"
            with open(_CONNECTIONS_LOG_PATH, "a", encoding="utf-8") as cf:
                cf.write(
                    f"[{now.strftime('%H:%M:%S')}] END {status} ({duration_ms}ms) "
                    f"action={result.get('action', '')} detail={str(detail)[:220]} "
                    f"run_log={os.path.basename(_RUN_LOG_PATH or '-')}\n"
                )
        except Exception:
            pass


def log(msg: str):
    line = f"[Globalapp] {msg}"
    print(line, flush=True)
    _RUN_LOG_LINES.append(f"[{datetime.now().strftime('%H:%M:%S')}] {line}")
    if _RUN_LOG_PATH:
        try:
            with open(_RUN_LOG_PATH, "a", encoding="utf-8") as f:
                f.write(f"[{datetime.now().strftime('%H:%M:%S')}] {line}\n")
        except Exception:
            pass


def _human_pause(page, min_ms: int = 250, max_ms: int = 750):
    """Sleeps a randomized human-like interval between UI interactions."""
    page.wait_for_timeout(random.randint(min_ms, max_ms))


def _jitter_ms(base_ms: int, spread_ms: int = 350) -> int:
    """Adds non-deterministic jitter to fixed post-action waits."""
    return base_ms + random.randint(0, spread_ms)

def normalize_str(s: str) -> str:
    if not s:
        return ""
    s = unicodedata.normalize("NFD", str(s))
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    return s.upper().strip()

def map_anesthesia(anesthesia_raw: str) -> str:
    norm = normalize_str(anesthesia_raw)
    if not norm:
        return "General"
    if "RAQUI" in norm or "ESPINAL" in norm:
        return "Raquidea"
    if "PERI" in norm or "EPIDURAL" in norm:
        return "Peridural"
    if "TRONC" in norm:
        return "Troncal"
    if "SEDA" in norm or "NLA" in norm:
        return "NLA"
    if "PLEX" in norm or "REGIONAL" in norm or "BLOQUEO" in norm:
        return "Plexual"
    if "LOCAL" in norm:
        return "Local"
    return "General"

def map_operating_room(or_name: str) -> str:
    norm = normalize_str(or_name)
    # Currently Quirófano 1 maps to QUIROFANO in Globalapp
    if "1" in norm or "QUIROFANO" in norm or not norm:
        return "QUIROFANO"
    return "QUIROFANO"

def map_specialty_service(specialty: str) -> str:
    norm = normalize_str(specialty)
    if "NEURO" in norm:
        return "NEUROLOGIA"
    if "MAXILO" in norm:
        return "MAXILOFACIAL"
    return "TRAUMATOLOGIA"

def has_anatomia_patologica(val: str) -> bool:
    norm = normalize_str(val)
    if not norm:
        return False
    if norm in ["NO", "NINGUNA", "NINGUNO", "N/A", "-", "SIN MUESTRA", "FALSE"]:
        return False
    return True

STOPWORDS = {"DE", "DEL", "LA", "LAS", "LOS", "SAN", "SANTA", "Y", "EL", "EN", "DA", "DO", "DI"}

def extract_name_tokens(s: str) -> set:
    """Extracts uppercase alphanumeric tokens (len >= 3) excluding common stop words."""
    norm = normalize_str(s)
    clean = re.sub(r'[^A-Z\s]', ' ', norm)
    return {w for w in clean.split() if len(w) >= 3 and w not in STOPWORDS}

def validate_patient_identity(dni_target: str, name_target: str, candidate_text: str) -> tuple:
    """
    Strict dual-check validation:
    1. Exact DNI match with numeric boundaries (ignoring formatted dots/commas).
    2. Surname/Name token intersection (subset matching) to prevent identity mismatch or typos.
    Returns: (is_match: bool, reason: str, error_msg: str)
      - is_match=True, reason='OK', error_msg=''
      - is_match=False, reason='DISCREPANCY', error_msg='...' (DNI matched but name belongs to another person)
      - is_match=False, reason='NO_DNI', error_msg='...'
    """
    clean_dni = re.sub(r'\D', '', str(dni_target or ''))
    if not clean_dni:
        return False, "NO_DNI", "No se proporcionó DNI objetivo para validar."

    norm_cand = normalize_str(candidate_text)
    # Strip dots/commas between digits so '34.123.456' -> '34123456'
    norm_cand_clean_nums = re.sub(r'(?<=\d)[.,](?=\d)', '', norm_cand)

    # 1. Exact DNI check with word/numeric boundary
    if not re.search(rf'(?<!\d){re.escape(clean_dni)}(?!\d)', norm_cand_clean_nums):
        return False, "NO_DNI", f"DNI {clean_dni} no coincide con el registro."

    # 2. Token intersection check if name_target is provided
    target_tokens = extract_name_tokens(name_target)
    if not target_tokens:
        return True, "OK", ""

    cand_tokens = extract_name_tokens(norm_cand)
    common = target_tokens.intersection(cand_tokens)
    if common:
        return True, "OK", ""

    return False, "DISCREPANCY", (
        f"Discrepancia de identidad: El DNI {clean_dni} fue hallado en GlobalApp pero figura para "
        f"'{candidate_text.strip()}', mientras que en el Panel de Cirugías el paciente es '{name_target}'."
    )

def _collapse_repeated(word: str) -> str:
    """Collapses consecutive duplicate letters (e.g. DEGANUTTI -> DEGANUTI) for typo-tolerant matching."""
    return re.sub(r'([A-Z])\1+', r'\1', normalize_str(word))

def extract_search_tokens(person_name: str, license_number: str = "") -> list:
    """Returns ordered search candidates for Globalapp professional lookup (license, surname, prefix, given name)."""
    candidates = []
    if license_number and str(license_number).strip():
        candidates.append(str(license_number).strip())
    if person_name:
        clean = re.sub(r'\b(?:dr|dra|lic|med|enf)\.?\b', ' ', person_name, flags=re.IGNORECASE)
        clean = clean.replace(",", " ").strip()
        parts = [p.strip() for p in clean.split() if len(p.strip()) >= 2]
        if parts:
            # Handle compound surnames like "DE LEON" or "DE LA CRUZ" before falling back to first non-stopword
            first_non_stop_idx = next(
                (idx for idx, tok in enumerate(parts) if len(tok) >= 3 and normalize_str(tok) not in STOPWORDS),
                0
            )
            if first_non_stop_idx > 0:
                compound = " ".join(parts[:first_non_stop_idx + 1])
                candidates.append(compound)
            primary = parts[first_non_stop_idx]
            if primary not in candidates:
                candidates.append(primary)
            if len(primary) >= 6:
                prefix = primary[:5]
                if prefix not in candidates:
                    candidates.append(prefix)
            for given in parts[first_non_stop_idx + 1:]:
                if len(given) >= 4 and normalize_str(given) not in STOPWORDS and given not in candidates:
                    candidates.append(given)
                    break
    return candidates

def get_modal_combobox(page, modal_index: int, fallback_selector: str = None):
    """
    Returns the nth [role='combobox'] inside .parte-quirurgico-create:
      0 = Quirófano
      1 = Tipo (Amb / Int)
      2 = Internación / Turno (a la derecha de Tipo)
      3 = Rol Profesional (Espe., Anes., Ayu. 1, Ayu 2)
      4 = Tipo de Anestesia
    """
    modal_combos = page.locator(".parte-quirurgico-create [role='combobox']")
    if modal_combos.count() > modal_index:
        return modal_combos.nth(modal_index)
    if fallback_selector:
        return page.locator(fallback_selector).first
    return modal_combos.first

def select_vs_combobox_option(page, combobox_selector: str, option_text: str, modal_index: int = None):
    """Opens a Vue-Select combobox and clicks the matching option (accent-insensitive fallback)."""
    try:
        combo = get_modal_combobox(page, modal_index, combobox_selector) if modal_index is not None else page.locator(combobox_selector).first
        combo.click()
        page.wait_for_timeout(400)
        opt = page.get_by_role("option", name=option_text, exact=True)
        if opt.count() == 0:
            opt = page.get_by_role("option", name=option_text)
        if opt.count() > 0:
            opt.first.click()
            page.wait_for_timeout(300)
            return True
        target_norm = normalize_str(option_text)
        opts = page.locator(".vs__dropdown-menu li, [role='option']")
        for idx in range(opts.count()):
            txt = opts.nth(idx).inner_text().strip()
            if normalize_str(txt) == target_norm:
                opts.nth(idx).click()
                page.wait_for_timeout(300)
                return True
        page.keyboard.press("Escape")
    except Exception as e:
        log(f"Advertencia seleccionando {option_text} en {combobox_selector}: {e}")
    return False

def check_and_select_internacion_modalidad(page) -> dict:
    """
    Cuando la modalidad es 'Int', interactúa con el selector contiguo a Tipo
    (.parte-quirurgico-create [role='combobox'] índice 2) para verificar y asociar
    la internación activa del paciente.
    """
    log("Verificando si el paciente tiene una internación cargada al lado de 'Int'...")
    try:
        # Dar margen a que GlobalApp complete GET /api/internaciones/get-all-int tras elegir 'Int'
        page.wait_for_timeout(900)

        # 1. Localizar estrictamente el 3er combobox dentro de .parte-quirurgico-create (índice 2 = a la derecha de Tipo)
        combo = get_modal_combobox(page, 2)
        if combo.count() == 0 or not combo.is_visible():
            log("Aviso: No se localizó visualmente el selector de internación contiguo a 'Int'.")
            return {"success": False, "reason": "COMBO_NOT_FOUND"}

        # 2. Verificar si ya tiene una internación autocompletada o seleccionada previamente
        try:
            v_select = combo.locator("xpath=ancestor::*[contains(@class, 'v-select')][1]")
            selected_badge = v_select.locator(".vs__selected")
            if selected_badge.count() > 0 and selected_badge.first.is_visible():
                curr_val = selected_badge.first.inner_text().strip()
                if curr_val:
                    log(f"Internación asignada en Globalapp: '{curr_val}'. Se conserva.")
                    return {"success": True, "selected": True, "internacion": curr_val, "already_set": True}
        except Exception:
            pass

        # 3. Desplegar el combobox para consultar las internaciones disponibles
        combo.click()
        page.wait_for_timeout(600)

        # 4. Inspeccionar opciones en el menú desplegable (.vs__dropdown-menu)
        menu_items = page.locator(".vs__dropdown-menu li").all()
        if not menu_items:
            menu_items = page.get_by_role("option").all()

        valid_options = []
        for item in menu_items:
            try:
                cls = item.get_attribute("class") or ""
                if "vs__no-options" in cls or "vs__dropdown-option--disabled" in cls:
                    continue
                txt = item.inner_text().strip()
                if txt and not any(ign in txt.lower() for ign in ["no matching", "sin opciones", "no hay"]):
                    valid_options.append((item, txt))
            except Exception:
                continue

        if valid_options:
            chosen_item, chosen_txt = valid_options[0]
            log(f"Internación activa encontrada para el paciente: '{chosen_txt}'. Seleccionando...")
            chosen_item.click()
            page.wait_for_timeout(400)
            return {"success": True, "selected": True, "internacion": chosen_txt}
        else:
            log("Aviso: El paciente NO tiene ninguna internación activa cargada en GlobalApp.")
            # Cerrar el dropdown para que no obstruya los campos inferiores
            try:
                page.keyboard.press("Escape")
            except Exception:
                pass
            page.wait_for_timeout(200)
            return {"success": True, "selected": False, "reason": "NO_ACTIVE_INTERNACION"}

    except Exception as e:
        log(f"Advertencia al verificar internación contigua a 'Int': {e}")
        try:
            page.keyboard.press("Escape")
        except Exception:
            pass
        return {"success": False, "error": str(e)}

def set_date_input_ddmmyyyy(page, input_locator, date_yyyy_mm_dd: str):
    """Formats YYYY-MM-DD to DD/MM/YYYY and fills a Globalapp date input."""
    try:
        dt = datetime.strptime(date_yyyy_mm_dd[:10], "%Y-%m-%d")
        ddmmyyyy = dt.strftime("%d/%m/%Y")
    except Exception:
        ddmmyyyy = date_yyyy_mm_dd
    input_locator.click()
    input_locator.fill(ddmmyyyy)
    input_locator.press("Tab")
    page.wait_for_timeout(300)

def _confirm_delete_dialog_if_present(page):
    """Clicks confirmation button if Globalapp prompts 'Se eliminara el Profesional seleccionado'."""
    page.wait_for_timeout(350)
    try:
        dlg = page.locator(".vs-dialog, [role='dialog']")
        if dlg.count() > 0 and dlg.first.is_visible():
            btn = dlg.first.locator("button").filter(has_text=re.compile(r"Aceptar|Accept|Eliminar|S[ií]", re.I))
            if btn.count() > 0 and btn.first.is_visible():
                btn.first.click()
                page.wait_for_timeout(450)
    except Exception:
        pass


def _fuzzy_surname_match(primary_surname: str, txt_words: set, has_given_hit: bool) -> int:
    """Returns 2 for exact surname match, 1 for double-letter/fuzzy match (requiring given-name hit if given name exists), else 0."""
    if not primary_surname:
        return 0
    if primary_surname in txt_words:
        return 2
    if not has_given_hit:
        return 0
    collapsed_target = _collapse_repeated(primary_surname)
    for w in txt_words:
        if len(w) < 3 or w.isdigit():
            continue
        if collapsed_target and _collapse_repeated(w) == collapsed_target:
            return 1
        if difflib.SequenceMatcher(None, primary_surname, w).ratio() >= 0.84:
            return 1
    return 0


def _find_matching_professional_text(items, person_name: str) -> str | None:
    """Picks the best professional suggestion matching primary surname (with double-letter/typo fallback) and given-name tokens."""
    raw_words = [
        normalize_str(w)
        for w in re.sub(r'\b(?:dr|dra|lic|med|enf)\.?\b', ' ', person_name or "", flags=re.IGNORECASE).replace(",", " ").split()
        if len(w) >= 3
    ]
    non_stop = [w for w in raw_words if w not in STOPWORDS]
    primary_surname = non_stop[0] if non_stop else (raw_words[0] if raw_words else "")
    extra_tokens = [w for w in non_stop[1:]]

    best_txt = None
    best_score = -1
    count = items.count()
    for idx in range(min(count, 25)):
        txt = items.nth(idx).inner_text().strip()
        if "\n" in txt or len(txt) > 80:
            continue
        norm_txt = normalize_str(txt)
        txt_words = set(re.sub(r'[^A-Z0-9\s]', ' ', norm_txt).split())
        if "-" not in norm_txt:
            continue
        given_hits = sum(1 for tok in extra_tokens if tok in txt_words)
        surname_tier = _fuzzy_surname_match(primary_surname, txt_words, given_hits >= 1 or not extra_tokens)
        if surname_tier > 0:
            score = (10 if surname_tier == 2 else 7) + given_hits * 5
            if score > best_score:
                best_score = score
                best_txt = txt
    return best_txt


def search_and_add_professional(page, role_label: str, person_name: str, license_number: str = "", anesthesia_type: str = None, is_first_on_create: bool = False):
    """
    Selects the explicit role in #vs6__combobox ('Espe.', 'Anes.', 'Ayu. 1', 'Ayu 2'),
    searches the professional in .gmed-search-suggest, clicks '+' and verifies table row insertion.
    """
    if not person_name and not license_number:
        return False

    log(f"Cargando profesional [{role_label}]: {person_name} (Mat: {license_number or 'N/A'})...")

    # 1. Select explicit role in modal combobox index 3 so we can skip Anes. if absent
    select_vs_combobox_option(page, "#vs6__combobox", role_label, modal_index=3)

    # 2. Search professional in gmed-search-suggest (poll up to 4.5s for autocomplete)
    candidates = extract_search_tokens(person_name, license_number)
    selected = False

    for token in candidates:
        try:
            suggest_box = page.locator(".parte-quirurgico-create .gmed-search-suggest input.vs-inputx").last
            suggest_box.click()
            suggest_box.fill("")
            page.wait_for_timeout(200)
            suggest_box.fill(token)

            matched_txt = None
            for _ in range(9):
                page.wait_for_timeout(500)
                items = page.locator(".parte-quirurgico-create .gmed-search-suggest .cursor-pointer").filter(has_text="- ")
                if items.count() == 0:
                    items = page.locator(".parte-quirurgico-create .cursor-pointer").filter(has_text="- ")
                matched_txt = _find_matching_professional_text(items, person_name)
                if matched_txt:
                    break

            if matched_txt:
                opt = page.locator(".parte-quirurgico-create .gmed-search-suggest .cursor-pointer").filter(has_text=matched_txt)
                if opt.count() > 0:
                    opt.last.click()
                else:
                    page.locator(".parte-quirurgico-create").get_by_text(matched_txt, exact=True).last.click()
                selected = True
                page.wait_for_timeout(450)
                break
        except Exception as e:
            log(f"Intento de búsqueda con '{token}' falló: {e}")

    if not selected:
        log(f"No se encontró coincidencia en Globalapp para [{role_label}] {person_name}.")
        return False

    # 3. If Anesthesia type is provided, select it in modal combobox index 4
    if anesthesia_type:
        mapped_anes = map_anesthesia(anesthesia_type)
        select_vs_combobox_option(page, "#vs7__combobox", mapped_anes, modal_index=4)

    # 4. Click the '+' button inside .parte-quirurgico-create (icon="icon-plus") and verify row added
    try:
        add_btn = page.locator('.parte-quirurgico-create button[icon="icon-plus"]')
        if add_btn.count() == 0:
            add_btn = page.locator(".parte-quirurgico-create button.vs-button-border").filter(
                has_not_text=re.compile(r"Guardar|Salir", re.I)
            )
        add_btn.first.click()

        added = False
        for _ in range(5):
            page.wait_for_timeout(450)
            curr = get_existing_professionals_in_modal(page)
            if role_label in curr:
                added = True
                break

        if added:
            log(f"Profesional [{role_label}] {person_name} agregado correctamente.")
            return True
        log(f"Advertencia: Se pulsó '+' pero [{role_label}] {person_name} no apareció en la tabla del modal.")
        return False
    except Exception as e:
        log(f"Error al presionar botón agregar profesional: {e}")
        return False

def get_existing_professionals_in_modal(page) -> dict:
    """
    Reads the current professionals table in the Globalapp modal.
    Returns dict mapping role ('Espe.', 'Anes.', 'Ayu. 1', 'Ayu 2') -> {'name': str, 'row_index': int}
    """
    existing = {}
    try:
        rows = page.locator(".parte-quirurgico-create tr.vs-tr, .parte-quirurgico-create table tr")
        if rows.count() == 0:
            rows = page.locator("tr.vs-tr, table tr")
        for i in range(rows.count()):
            txt = rows.nth(i).inner_text().strip()
            for r in ["Espe.", "Anes.", "Ayu. 1", "Ayu 2"]:
                if r in txt:
                    existing[r] = {"text": normalize_str(txt), "row": rows.nth(i)}
    except Exception as e:
        log(f"Error leyendo tabla de profesionales existentes: {e}")
    return existing

def sync_professionals_in_modal(page, payload: dict):
    """
    Reviews and updates Espe., Anes., Ayu. 1, Ayu 2 in the open Globalapp modal.
    If a role changed professional, deletes the old row and adds the new one.
    If Anes. is empty, explicitly selects 'Ayu. 1' / 'Ayu 2' in #vs6__combobox to skip Anes.
    """
    existing = get_existing_professionals_in_modal(page)
    log(f"Profesionales actuales en Globalapp: { {k: v['text'] for k, v in existing.items()} }")

    is_local_anes = map_anesthesia(payload.get("anesthesiaType", "")) == "Local"
    desired_anes_name = "" if is_local_anes else payload.get("anesthetistName", "")
    desired_anes_lic = "" if is_local_anes else payload.get("anesthetistLicense", "")

    desired_roles = [
        ("Espe.", payload.get("doctorName", ""), payload.get("doctorLicense", "")),
        ("Anes.", desired_anes_name, desired_anes_lic),
        ("Ayu. 1", payload.get("ayudante1Name", ""), payload.get("ayudante1License", "")),
        ("Ayu 2", payload.get("ayudante2Name", ""), payload.get("ayudante2License", "")),
    ]

    for role_label, desired_name, desired_lic in desired_roles:
        desired_words = [
            normalize_str(w)
            for w in re.sub(r'\b(?:dr|dra|lic|med|enf)\.?\b', ' ', desired_name or "", flags=re.IGNORECASE).replace(",", " ").split()
            if len(w) >= 3 and normalize_str(w) not in STOPWORDS
        ]
        current_entry = existing.get(role_label)

        if not desired_name:
            # If user cleared a previously loaded assistant/anesthetist in the form, remove it from Globalapp
            if current_entry and role_label != "Espe.":
                try:
                    log(f"Eliminando rol {role_label} que fue quitado de la planilla...")
                    del_btn = current_entry["row"].locator("svg.feather-trash-2, svg, button, i").last
                    if del_btn.count() > 0:
                        del_btn.click()
                        _confirm_delete_dialog_if_present(page)
                except Exception as e:
                    log(f"No se pudo eliminar fila de {role_label}: {e}")
            continue

        # Check if already present and matches
        if current_entry:
            curr_txt = current_entry["text"]
            curr_words = set(re.sub(r'[^A-Z0-9\s]', ' ', curr_txt).split())
            primary_desired = desired_words[0] if desired_words else ""
            extra_desired = desired_words[1:]
            lic_hit = bool(desired_lic and str(desired_lic).strip() in curr_words)
            given_hit = bool(not extra_desired or any(t in curr_words for t in extra_desired))
            same_person = lic_hit or bool(_fuzzy_surname_match(primary_desired, curr_words, given_hit))
            if same_person:
                log(f"Rol [{role_label}] ya tiene cargado a {desired_name}. Sin cambios.")
                continue
            else:
                # Different professional in that role -> delete old row first
                try:
                    log(f"Actualizando rol [{role_label}]: reemplazando anterior por {desired_name}...")
                    del_btn = current_entry["row"].locator("svg.feather-trash-2, svg, button, i").last
                    if del_btn.count() > 0:
                        del_btn.click()
                        _confirm_delete_dialog_if_present(page)
                except Exception as e:
                    log(f"Advertencia eliminando profesional previo en {role_label}: {e}")

        # Add desired professional with explicit role selection
        added = search_and_add_professional(page, role_label, desired_name, desired_lic)
        if role_label == "Espe." and not added:
            raise RuntimeError(
                f"No se pudo cargar al especialista obligatorio '{desired_name}' en la tabla de GlobalApp."
            )

def _poll_patient_suggestion(page, scope_prefix: str, dni: str, patient_name: str, max_attempts: int = 10):
    """Polls clickable autocomplete options (.gmed-search-suggest .cursor-pointer) returning (option_locator, text, discrepancy_msg)."""
    primary_sel = (
        f"{scope_prefix} .gmed-search-suggest .cursor-pointer"
        if scope_prefix
        else ".gmed-search-suggest .cursor-pointer"
    )
    fallback_sel = (
        f"{scope_prefix} .animate > div, {scope_prefix} [role='option']"
        if scope_prefix
        else ".animate > div, [role='option']"
    )
    discrepancy_msg = None
    for _ in range(max_attempts):
        page.wait_for_timeout(500)
        suggestions = page.locator(primary_sel).filter(has_text="- ")
        if suggestions.count() == 0:
            suggestions = page.locator(fallback_sel).filter(has_text="- ")
        count = min(suggestions.count(), 30)
        for i in range(count):
            opt = suggestions.nth(i)
            try:
                if not opt.is_visible():
                    continue
                txt = opt.inner_text().strip()
            except Exception:
                continue
            if "\n" in txt or len(txt) > 100:
                continue
            is_match, reason, msg = validate_patient_identity(dni, patient_name, txt)
            if is_match:
                return opt, txt, None
            elif reason == "DISCREPANCY":
                discrepancy_msg = msg
        if discrepancy_msg:
            return None, None, discrepancy_msg
    return None, None, None


def _submit_and_verify_parte_save(page, is_create: bool):
    """Clicks Guardar inside .parte-quirurgico-create and verifies the modal closed and HTTP save succeeded."""
    save_net = {"status": None, "body": ""}

    def on_save_resp(resp):
        if "parte-quirurgico/create" in resp.url or "parte-quirurgico/update" in resp.url:
            save_net["status"] = resp.status
            try:
                save_net["body"] = resp.text()[:300]
            except Exception:
                pass

    page.on("response", on_save_resp)
    try:
        modal = page.locator(".parte-quirurgico-create")
        guardar_btn = modal.get_by_role("button", name="Guardar")
        if guardar_btn.count() == 0:
            guardar_btn = page.get_by_role("button", name="Guardar")
        guardar_btn.first.click()

        for _ in range(18):
            page.wait_for_timeout(450)
            modal_visible = False
            try:
                modal_visible = modal.is_visible()
            except Exception:
                modal_visible = False

            if not modal_visible:
                if save_net["status"] is not None and save_net["status"] >= 400:
                    raise RuntimeError(f"GlobalApp devolvió HTTP {save_net['status']} al guardar: {save_net['body']}")
                return

            dlg = page.locator(".vs-dialog, [role='dialog']")
            if dlg.count() > 0 and dlg.first.is_visible():
                cancel_btn = dlg.first.locator("button").filter(has_text=re.compile(r"Cancelar|Cancel|\bNo\b", re.I))
                accept_btn = dlg.first.locator("button").filter(has_text=re.compile(r"Aceptar|Accept|Confirmar|S[ií]", re.I))
                if cancel_btn.count() > 0 and accept_btn.count() > 0:
                    accept_btn.first.click()
                    page.wait_for_timeout(600)
                    if modal.is_visible():
                        g2 = modal.get_by_role("button", name="Guardar")
                        if g2.count() > 0 and g2.first.is_visible():
                            g2.first.click()
                    continue
                dlg_msg = _extract_globalapp_modal_error(page)
                if dlg_msg:
                    raise RuntimeError(f"GlobalApp rechazó el guardado: {dlg_msg}")

        if save_net["status"] is not None and save_net["status"] >= 400:
            raise RuntimeError(f"GlobalApp devolvió HTTP {save_net['status']} al guardar: {save_net['body']}")

        if modal.is_visible():
            dlg_msg = _extract_globalapp_modal_error(page)
            action_txt = "crear" if is_create else "actualizar"
            raise RuntimeError(
                f"El modal de GlobalApp permaneció abierto tras intentar {action_txt} el parte"
                + (f": {dlg_msg}" if dlg_msg else ".")
            )
    finally:
        try:
            page.remove_listener("response", on_save_resp)
        except Exception:
            pass


def _row_matches_patient(row_text: str, dni: str, patient_name: str) -> bool:
    """Returns True only when a GlobalApp grid row strictly belongs to the target patient (by DNI or surname+name tokens)."""
    norm_row = normalize_str(row_text)
    if not norm_row or "NO HAY DATOS" in norm_row:
        return False
    has_dni_match, reason, _ = validate_patient_identity(dni, patient_name, row_text)
    if has_dni_match:
        return True
    if reason == "DISCREPANCY":
        return False
    target_tokens = extract_name_tokens(patient_name)
    if not target_tokens:
        return False
    row_tokens = extract_name_tokens(norm_row)
    ordered_tokens = [
        w
        for w in re.sub(r'[^A-Z\s]', ' ', normalize_str(patient_name)).split()
        if len(w) >= 3 and w not in STOPWORDS
    ]
    primary_surname = ordered_tokens[0] if ordered_tokens else ""
    if primary_surname and primary_surname not in row_tokens:
        return False
    return len(target_tokens.intersection(row_tokens)) >= min(2, len(target_tokens))


def find_existing_surgery_in_globalapp(page, dni: str, patient_name: str, surgery_date: str, specialty: str) -> bool:
    """
    Searches in Quirofanos list by patient DNI and surgery date.
    Requires both a selectable patient filter match and row-level patient verification before clicking 'Modificar'.
    """
    log(f"Buscando cirugía existente en Globalapp para DNI {dni} en fecha {surgery_date}...")
    try:
        # 1. Set Desde / Hasta dates ONLY via Flatpickr inputs (before filling patient filter so .vs-inputx isn't touched)
        target_iso = surgery_date[:10]
        page.evaluate("""(args) => {
            const fps = document.querySelectorAll('.flatpickr-input');
            fps.forEach(fp => {
                if (fp._flatpickr) {
                    fp._flatpickr.setDate(args.iso, true);
                }
            });
        }""", {"iso": target_iso})
        page.wait_for_timeout(300)

        # 2. Fill patient DNI in first search box and click the actual suggestion item (.cursor-pointer)
        search_box = page.get_by_role("textbox").first
        search_box.click()
        search_box.fill("")
        page.wait_for_timeout(200)
        search_box.fill(str(dni).strip())

        matched_opt, matched_txt, discrepancy_err = _poll_patient_suggestion(page, "", dni, patient_name, max_attempts=10)
        if discrepancy_err:
            log(f"[Globalapp] {discrepancy_err}")
            return False
        if not matched_opt:
            log(f"[Globalapp] No se seleccionó sugerencia de paciente en filtro para DNI {dni}; omitiendo búsqueda previa por seguridad.")
            return False

        matched_opt.click()
        page.wait_for_timeout(500)

        # 3. Click Buscar
        page.get_by_role("button", name=" Buscar").click()
        page.wait_for_timeout(2000)

        # 4. Verify grid row strictly belongs to target patient before opening Modificar
        service_name = map_specialty_service(specialty)
        rows = page.locator("tbody tr, tr.vs-tr, [role='row']")
        matched_row = None
        fallback_row = None
        for idx in range(rows.count()):
            row = rows.nth(idx)
            try:
                rtxt = row.inner_text().strip()
            except Exception:
                continue
            norm_r = normalize_str(rtxt)
            if ("QUIROFANO" in norm_r and "ESPE" in norm_r and "PACIENTE" in norm_r) or not _row_matches_patient(rtxt, dni, patient_name):
                continue
            if service_name in norm_r:
                matched_row = row
                break
            if fallback_row is None:
                fallback_row = row

        chosen_row = matched_row or fallback_row
        if chosen_row is not None:
            chosen_row.click()
            page.wait_for_timeout(400)
            page.get_by_role("button", name=" Modificar").click()
            page.wait_for_timeout(2000)
            log(f"Cirugía localizada para {matched_txt or patient_name} y abierta en modo Modificar.")
            return True

        log("No se encontró cirugía previa para esa fecha/paciente en Globalapp.")
        return False
    except Exception as e:
        log(f"Error buscando cirugía existente: {e}")
        return False

def create_new_surgery_in_globalapp(page, payload: dict) -> bool:
    """Executes Stage 1 (Agregar nueva cirugía) and also syncs any extra fields if present."""
    dni = str(payload.get("patientDni", "")).strip()
    patient_name = payload.get("patientName", "")
    or_name = payload.get("orName", "Quirófano 1")
    specialty = payload.get("specialty", "TRAUMATOLOGIA")
    surgery_date = payload.get("surgeryDate", datetime.now().strftime("%Y-%m-%d"))
    start_time = (payload.get("startTime") or "08:00")[:5]
    end_time = (payload.get("endTime") or "09:00")[:5]
    is_ambulatory = bool(payload.get("isAmbulatory", False))
    anesthesia_type = payload.get("anesthesiaType", "General")

    log(f"Iniciando alta de cirugía en Globalapp para DNI {dni} ({patient_name})...")

    page.get_by_role("button", name=" Agregar").click()
    page.wait_for_timeout(2000)

    # 1. Search patient by DNI exclusively with strict double check (DNI + Name tokens)
    search_term = dni if dni else patient_name
    if not search_term:
        raise RuntimeError("No se proporcionó DNI del paciente para dar de alta la cirugía en Globalapp.")

    modal_pat = page.locator(".parte-quirurgico-create .gmed-search-suggest input.vs-inputx")
    pat_input = modal_pat.first if modal_pat.count() > 0 else page.get_by_role("textbox").nth(1)
    pat_input.click()
    pat_input.fill(search_term)

    matched_pat_opt, matched_pat_txt, discrepancy_msg = _poll_patient_suggestion(
        page, ".parte-quirurgico-create", dni, patient_name, max_attempts=10
    )

    if matched_pat_opt:
        matched_pat_opt.click()
        page.wait_for_timeout(600)
    elif matched_pat_txt:
        page.locator(".parte-quirurgico-create").get_by_text(matched_pat_txt, exact=True).last.click()
        page.wait_for_timeout(600)
    elif discrepancy_msg:
        raise RuntimeError(discrepancy_msg)
    else:
        raise RuntimeError(f"No se encontró al paciente con DNI {dni} ({patient_name}) en el padrón de GlobalApp. Verifique si está registrado.")

    # 2. Select Quirófano (Quirófano 1 -> QUIROFANO) in modal combobox index 0
    target_or = map_operating_room(or_name)
    select_vs_combobox_option(page, ".vs__actions", target_or, modal_index=0)
    page.wait_for_timeout(400)

    # 3. Select Servicio / Patología (TRAUMATOLOGIA by default)
    target_service = map_specialty_service(specialty)
    pat_search_btn = page.locator(".parte-quirurgico-create button.vs-button-primary.vs-button-filled").first
    if pat_search_btn.count() > 0:
        pat_search_btn.click()
    else:
        page.get_by_role("button").nth(2).click()
    page.wait_for_timeout(1200)
    page.get_by_role("gridcell", name=target_service).first.click()
    page.wait_for_timeout(300)
    page.get_by_role("button", name=" Seleccionar").click()
    page.wait_for_timeout(800)

    # 4. Fill Start Date & Time + End Date & Time
    set_date_input_ddmmyyyy(page, page.get_by_role("textbox").nth(3), surgery_date)
    page.get_by_role("textbox").nth(4).fill(start_time)
    page.get_by_role("textbox").nth(4).press("Tab")
    set_date_input_ddmmyyyy(page, page.get_by_role("textbox").nth(5), surgery_date)
    page.locator("div:nth-child(4) > .w-full.flex.items-center > .w-24").fill(end_time)
    page.wait_for_timeout(300)

    # 5. Select Tipo: Int or Amb in modal combobox index 1
    modalidad_label = "Amb" if is_ambulatory else "Int"
    select_vs_combobox_option(page, "#vs4__combobox", modalidad_label, modal_index=1)
    if modalidad_label == "Int":
        payload["internacionResult"] = check_and_select_internacion_modalidad(page)

    # 6. Select Anesthesia Type in modal combobox index 4
    mapped_anes = map_anesthesia(anesthesia_type)
    select_vs_combobox_option(page, "#vs7__combobox", mapped_anes, modal_index=4)

    # 7. Check Anatomía Patológica if already present
    anat_check = page.get_by_role("checkbox").first
    if has_anatomia_patologica(payload.get("anatomiaPatologica", "")):
        if not anat_check.is_checked():
            anat_check.check()
    else:
        if anat_check.is_checked():
            anat_check.uncheck()

    # 8. Add Specialist (Espe.) + any other professionals already present in payload
    sync_professionals_in_modal(page, payload)

    # 9. Save surgery and verify modal actually closed without rejection
    _submit_and_verify_parte_save(page, is_create=True)

    log("Cirugía dada de alta exitosamente en Globalapp.")
    return True

def update_existing_surgery_in_globalapp(page, payload: dict) -> bool:
    """Updates an already open surgery in Modificar mode, reviewing all fields and professionals."""
    surgery_date = payload.get("surgeryDate", datetime.now().strftime("%Y-%m-%d"))
    start_time = payload.get("startTime")
    end_time = payload.get("endTime")
    is_ambulatory = payload.get("isAmbulatory")
    anesthesia_type = payload.get("anesthesiaType")

    log("Repasando y actualizando todos los datos en el modal de Globalapp...")

    # 1. Update Start Time if provided
    if start_time:
        st_clean = start_time[:5]
        try:
            page.get_by_role("textbox").nth(4).click()
            page.get_by_role("textbox").nth(4).fill(st_clean)
        except Exception as e:
            log(f"Aviso actualizando hora inicio: {e}")

    # 2. Update End Time if provided
    if end_time:
        et_clean = end_time[:5]
        try:
            end_input = page.locator("div:nth-child(4) > .w-full.flex.items-center > .w-24")
            end_input.click()
            end_input.fill(et_clean)
        except Exception as e:
            log(f"Aviso actualizando hora fin: {e}")

    # 3. Review Tipo (Int / Amb) in modal combobox index 1
    if is_ambulatory is not None:
        modalidad_label = "Amb" if bool(is_ambulatory) else "Int"
        select_vs_combobox_option(page, "#vs4__combobox", modalidad_label, modal_index=1)
        if modalidad_label == "Int":
            payload["internacionResult"] = check_and_select_internacion_modalidad(page)

    # 4. Review Anesthesia Type in modal combobox index 4
    if anesthesia_type:
        mapped_anes = map_anesthesia(anesthesia_type)
        select_vs_combobox_option(page, "#vs7__combobox", mapped_anes, modal_index=4)

    # 5. Review Anatomía Patológica checkbox
    try:
        anat_check = page.get_by_role("checkbox").first
        should_check = has_anatomia_patologica(payload.get("anatomiaPatologica", ""))
        if should_check and not anat_check.is_checked():
            log("Marcando tilde de Anatomía Patológica...")
            anat_check.check()
        elif not should_check and anat_check.is_checked():
            log("Desmarcando tilde de Anatomía Patológica...")
            anat_check.uncheck()
    except Exception as e:
        log(f"Aviso verificando Anatomía Patológica: {e}")

    # 6. Review & Sync Professionals (Espe., Anes., Ayu. 1, Ayu 2)
    sync_professionals_in_modal(page, payload)

    # 7. Save changes and verify modal actually closed without rejection
    _submit_and_verify_parte_save(page, is_create=False)

    log("Cirugía actualizada y sincronizada con éxito en Globalapp.")
    return True

def _extract_globalapp_modal_error(page) -> str:
    """Reads any visible GlobalApp modal/dialog/notification message (e.g. .vs-dialog-text) and closes Accept if present."""
    for sel in [".vs-dialog-text", ".vs-dialog", "[role='dialog']", ".swal2-html-container", ".vs-notifications"]:
        try:
            loc = page.locator(sel)
            if loc.count() > 0 and loc.first.is_visible():
                raw = loc.first.inner_text().strip()
                lines = [
                    ln.strip()
                    for ln in raw.splitlines()
                    if ln.strip() and ln.strip().lower() not in {"accept", "aceptar", "close", "cerrar", "advertencia", "atención", "error"}
                ]
                msg = " ".join(lines).strip()
                if msg:
                    try:
                        acc = page.locator(".vs-dialog button, [role='dialog'] button").filter(has_text=re.compile(r"Accept|Aceptar", re.I))
                        if acc.count() > 0 and acc.first.is_visible():
                            acc.first.click()
                    except Exception:
                        pass
                    return msg
        except Exception:
            continue
    return ""


def _attach_diagnostics(page) -> dict:
    """Attaches lightweight console and network error listeners to a Playwright page."""
    diag = {"console_errors": [], "network_errors": []}

    def on_console(msg):
        if msg.type in ("error", "warning") and len(diag["console_errors"]) < 25:
            diag["console_errors"].append(f"[{msg.type}] {msg.text[:300]}")

    def on_request_failed(req):
        if len(diag["network_errors"]) < 25:
            failure = req.failure or "unknown"
            diag["network_errors"].append(f"[REQ_FAILED] {req.method} {req.url[:180]} -> {failure}")

    def on_response(resp):
        if resp.status >= 400 and len(diag["network_errors"]) < 25:
            diag["network_errors"].append(f"[HTTP {resp.status}] {resp.request.method} {resp.url[:180]}")

    page.on("console", on_console)
    page.on("requestfailed", on_request_failed)
    page.on("response", on_response)
    return diag


def _capture_error_artifacts(
    page,
    payload: dict,
    stage: str,
    error_msg: str,
    exc: Exception = None,
    diagnostics: dict = None,
) -> dict:
    """Saves a full-page screenshot and diagnostic log (URL, modal, network/console, traceback) on failure."""
    import traceback

    err_dir = _resolve_writable_dir("globalapp_errors")
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    dni = str((payload or {}).get("patientDni", "sin_dni")).strip() or "sin_dni"
    safe_stage = re.sub(r"[^a-zA-Z0-9_-]+", "_", stage)
    screenshot_path = os.path.join(err_dir, f"error_{ts}_{dni}_{safe_stage}.png")
    log_path = os.path.join(err_dir, f"error_{ts}_{dni}_{safe_stage}.log")

    current_url = ""
    page_title = ""
    visible_text = ""
    modal_err = ""
    try:
        current_url = page.url
    except Exception:
        pass
    try:
        page_title = page.title()
    except Exception:
        pass
    try:
        modal_err = _extract_globalapp_modal_error(page)
    except Exception:
        pass
    try:
        body_txt = page.locator("body").inner_text(timeout=2000).strip()
        visible_text = " | ".join(ln.strip() for ln in body_txt.splitlines() if ln.strip())[:800]
    except Exception:
        pass
    try:
        page.screenshot(path=screenshot_path, full_page=True)
    except Exception:
        screenshot_path = None

    try:
        with open(log_path, "w", encoding="utf-8") as lf:
            lf.write(f"Timestamp: {ts}\n")
            lf.write(f"Stage: {stage}\n")
            lf.write(f"Action: {(payload or {}).get('action')}\n")
            lf.write(f"DNI: {dni}\n")
            lf.write(f"Patient: {(payload or {}).get('patientName', '')}\n")
            lf.write(f"URL: {current_url}\n")
            lf.write(f"Title: {page_title}\n")
            lf.write(f"Modal/Alert: {modal_err or 'ninguno'}\n")
            lf.write(f"Error: {error_msg}\n")
            if visible_text:
                lf.write(f"\nVisible body text (excerpt):\n{visible_text}\n")
            if diagnostics:
                if diagnostics.get("network_errors"):
                    lf.write("\nNetwork errors (>=400 / failed):\n" + "\n".join(diagnostics["network_errors"]) + "\n")
                if diagnostics.get("console_errors"):
                    lf.write("\nConsole warnings/errors:\n" + "\n".join(diagnostics["console_errors"]) + "\n")
            if exc is not None:
                lf.write("\nTraceback:\n" + traceback.format_exc())
    except Exception:
        log_path = None

    log(f"[{stage}] ERROR: {error_msg} | URL: {current_url} | Modal: {modal_err or '-'} | Screenshot: {screenshot_path} | Log: {log_path}")
    return {
        "screenshot": screenshot_path,
        "log_file": log_path,
        "url": current_url,
        "modal_error": modal_err,
    }


class GlobalappAuthRequiredError(RuntimeError):
    """Raised when GlobalApp login requires human verification or manual sign-in."""


def _get_session_file_path(profile_base_dir: str) -> str:
    return os.path.join(profile_base_dir, "globalapp_session.json")


def _session_fingerprint(token_cookie: str) -> str:
    clean = str(token_cookie or "").strip()
    if clean.startswith("token="):
        clean = clean[len("token="):]
    if not clean:
        return ""
    return hashlib.sha256(clean.encode("utf-8")).hexdigest()[:16]


def _decode_jwt_meta(token_cookie: str) -> dict:
    """Safely extracts iat/exp timestamps and TTL seconds from a JWT token string (if JWT)."""
    clean = str(token_cookie or "").strip()
    if clean.startswith("token="):
        clean = clean[len("token="):]
    parts = clean.split(".")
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


def _read_saved_session_meta(session_file: str) -> dict:
    if not os.path.exists(session_file):
        return {}
    try:
        with open(session_file, "r", encoding="utf-8") as sf:
            data = json.load(sf) or {}
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _extract_token_cookie(context, page=None) -> str:
    """Extracts the GlobalApp 'token=...' cookie from browser context or localStorage fallback."""
    try:
        cookies = context.cookies(["https://er.globalapp.ar", "https://api.er.globalapp.ar"])
        for c in cookies:
            if c.get("name") == "token" and c.get("value"):
                return f"token={c['value']}"
    except Exception:
        pass
    if page is not None:
        try:
            ls_tok = page.evaluate(
                "() => window.localStorage.getItem('token') || window.localStorage.getItem('auth_token') || ''"
            )
            if ls_tok and isinstance(ls_tok, str) and ls_tok.strip():
                clean_tok = ls_tok.strip()
                return clean_tok if clean_tok.startswith("token=") else f"token={clean_tok}"
        except Exception:
            pass
    return ""


def _save_globalapp_session(context, page, session_file: str, auth_meta: dict = None) -> tuple:
    """Saves Playwright storage_state + lifecycle timestamps and returns ('token=...', telemetry_dict)."""
    token_cookie = _extract_token_cookie(context, page)
    now_ts = time.time()
    prev = _read_saved_session_meta(session_file)
    prev_sid = str(prev.get("session_id") or "")
    prev_login_at = prev.get("login_at")
    prev_last_alive = prev.get("last_alive_at")

    sid = _session_fingerprint(token_cookie)
    outcome = (auth_meta or {}).get("outcome") or "reused"
    had_challenge = bool((auth_meta or {}).get("had_challenge", False))
    is_new_login = outcome in ("login_auto", "login_manual") or (sid and prev_sid and sid != prev_sid) or not prev_login_at

    if is_new_login:
        login_at = now_ts
        last_alive_at = now_ts
        reused_count = 0
    else:
        login_at = float(prev_login_at)
        last_alive_at = now_ts
        reused_count = int(prev.get("reused_count") or 0) + (1 if outcome == "reused" else 0)

    previous_duration_sec = None
    previous_elapsed_sec = None
    if is_new_login and prev_sid and prev_login_at:
        try:
            previous_duration_sec = int(max(0, float(prev_last_alive or prev_login_at) - float(prev_login_at)))
            previous_elapsed_sec = int(max(0, now_ts - float(prev_login_at)))
        except Exception:
            pass

    try:
        state = context.storage_state()
        if isinstance(state, dict):
            state["saved_at"] = now_ts
            state["session_id"] = sid or prev_sid
            state["login_at"] = login_at
            state["last_alive_at"] = last_alive_at
            state["reused_count"] = reused_count
            if token_cookie:
                state["token_cookie"] = token_cookie
            with open(session_file, "w", encoding="utf-8") as sf:
                json.dump(state, sf, ensure_ascii=False)
    except Exception as e:
        log(f"Aviso: no se pudo guardar globalapp_session.json: {e}")

    telemetry = {
        "sessionId": sid or prev_sid,
        "outcome": outcome,
        "hadChallenge": had_challenge,
        "hostName": socket.gethostname(),
        "reusedCount": reused_count,
        "currentSessionAgeSeconds": int(max(0, now_ts - login_at)),
        "detail": (auth_meta or {}).get("detail"),
        **_decode_jwt_meta(token_cookie),
    }
    if prev_sid and is_new_login and prev_sid != (sid or prev_sid):
        telemetry["previousSessionId"] = prev_sid
        telemetry["previousSessionDurationSeconds"] = previous_duration_sec
        telemetry["previousSessionElapsedSeconds"] = previous_elapsed_sec

    return token_cookie, telemetry


def _restore_globalapp_session(context, session_file: str, cloud_cookie: str = ""):
    """Restores saved session cookies (which Chromium wipes on exit) before checking GlobalApp session."""
    try:
        existing = context.cookies(["https://er.globalapp.ar", "https://api.er.globalapp.ar"])
    except Exception:
        existing = []
    has_token = any(c.get("name") == "token" and c.get("value") for c in existing)

    if os.path.exists(session_file):
        try:
            with open(session_file, "r", encoding="utf-8") as sf:
                state = json.load(sf)
            raw_cookies = state.get("cookies") or []
            file_has_token = any(
                str(c.get("name")) == "token" and c.get("value") and "globalapp.ar" in str(c.get("domain") or "")
                for c in raw_cookies
            )
            if file_has_token:
                # Quitar TODOS los token viejos del perfil (pueden estar en otro dominio, ej. .globalapp.ar
                # inyectado desde cloud): si conviven dos, GlobalApp toma el vencido y redirige a /login.
                try:
                    keep = [c for c in existing if c.get("name") != "token"]
                    context.clear_cookies()
                    if keep:
                        context.add_cookies(keep)
                    existing = keep
                except Exception as e:
                    log(f"Aviso: no se pudieron limpiar tokens viejos: {e}")
            # localStorage guardado (login en ventana Electron): se reinyecta en er.globalapp.ar
            try:
                ls_items = {}
                for origin in state.get("origins") or []:
                    if "globalapp.ar" in str(origin.get("origin") or ""):
                        for it in origin.get("localStorage") or []:
                            if it.get("name") is not None:
                                ls_items[str(it["name"])] = str(it.get("value") or "")
                if ls_items:
                    context.add_init_script(
                        "(() => { try { if (!location.hostname.endsWith('globalapp.ar')) return; const d = "
                        + json.dumps(ls_items)
                        + "; for (const k in d) localStorage.setItem(k, d[k]); } catch (e) {} })();"
                    )
                    log(f"Restaurados {len(ls_items)} item(s) de localStorage de GlobalApp.")
            except Exception as e:
                log(f"Aviso: no se pudo restaurar localStorage: {e}")
            to_add = []
            existing_keys = {(c.get("name"), c.get("domain"), c.get("path")) for c in existing}
            for c in raw_cookies:
                domain = str(c.get("domain") or "")
                name = str(c.get("name") or "")
                val = str(c.get("value") or "")
                if not name or not val or "globalapp.ar" not in domain:
                    continue
                key = (name, domain, c.get("path") or "/")
                # El token del archivo es siempre el más reciente (Electron login / keep-alive): pisa al del perfil.
                if key in existing_keys and name != "token":
                    continue
                cookie_obj = {
                    "name": name,
                    "value": val,
                    "domain": domain,
                    "path": c.get("path") or "/",
                    "httpOnly": bool(c.get("httpOnly", False)),
                    "secure": bool(c.get("secure", True)),
                }
                same_site = c.get("sameSite")
                if same_site in ("Strict", "Lax", "None"):
                    cookie_obj["sameSite"] = same_site
                exp = c.get("expires")
                if isinstance(exp, (int, float)) and exp > 0:
                    cookie_obj["expires"] = exp
                to_add.append(cookie_obj)
            if to_add:
                context.add_cookies(to_add)
                has_token = has_token or any(c.get("name") == "token" for c in to_add)
                log(f"Restauradas {len(to_add)} cookie(s) de sesión desde globalapp_session.json.")
        except Exception as e:
            log(f"Aviso: no se pudo restaurar globalapp_session.json: {e}")

    if not has_token and cloud_cookie and isinstance(cloud_cookie, str):
        clean_val = cloud_cookie.strip()
        if clean_val.startswith("token="):
            clean_val = clean_val[len("token="):]
        if clean_val:
            try:
                context.add_cookies([
                    {
                        "name": "token",
                        "value": clean_val,
                        "domain": ".globalapp.ar",
                        "path": "/",
                        "secure": True,
                    }
                ])
                log("Cookie de sesión restaurada desde nube (cloud_session).")
            except Exception as e:
                log(f"Aviso: no se pudo inyectar cloudSessionCookie: {e}")


def _bring_window_to_front(context, page):
    """Restores a minimized browser window and focuses the active tab for human interaction."""
    try:
        cdp = context.new_cdp_session(page)
        win = cdp.send("Browser.getWindowForTarget")
        cdp.send("Browser.setWindowBounds", {
            "windowId": win["windowId"],
            "bounds": {"windowState": "normal"},
        })
    except Exception:
        pass
    try:
        page.bring_to_front()
    except Exception:
        pass


def _is_globalapp_logged_in(page) -> bool:
    try:
        if "/login" in (page.url or ""):
            return False
        return (
            page.get_by_role("link", name="Internaciones").count() > 0
            or page.get_by_role("link", name="Quirofanos").count() > 0
        )
    except Exception:
        return False


def _has_human_verification_challenge(page) -> bool:
    """Detects whether GlobalApp login currently displays a CAPTCHA / anti-bot verification widget."""
    try:
        for frame in page.frames:
            f_url = (frame.url or "").lower()
            if any(k in f_url for k in ("turnstile", "challenges.cloudflare", "recaptcha", "hcaptcha", "captcha")):
                return True
    except Exception:
        pass

    selectors = [
        'iframe[src*="turnstile"]',
        'iframe[src*="cloudflare"]',
        'iframe[src*="recaptcha"]',
        'iframe[src*="hcaptcha"]',
        'iframe[src*="captcha"]',
        '.cf-turnstile',
        '[id*="turnstile"]',
        '[class*="turnstile"]',
        '.g-recaptcha',
        '.h-captcha',
        '[data-sitekey]',
        'input[name="cf-turnstile-response"]',
        'textarea[name="g-recaptcha-response"]',
    ]
    for sel in selectors:
        try:
            if page.locator(sel).count() > 0:
                return True
        except Exception:
            pass

    try:
        if "/login" in (page.url or ""):
            body_text = (page.locator("body").inner_text(timeout=1000) or "").lower()
            if any(
                phrase in body_text
                for phrase in (
                    "verify you are human",
                    "verifica que eres humano",
                    "verificá que sos humano",
                    "no soy un robot",
                    "i'm not a robot",
                    "i am not a robot",
                    "soy humano",
                    "verificación de seguridad",
                    "verificacion de seguridad",
                    "esperá a que termine",
                    "espera a que termine",
                    "cloudflare",
                    "checking your browser",
                )
            ):
                return True
    except Exception:
        pass
    return False


def _prefill_login_fields_if_empty(page, user_email: str, user_password: str):
    """Pre-fills GlobalApp credentials when inputs are empty without submitting or touching challenges."""
    try:
        user_box = page.get_by_role("textbox", name="Ingrese su usuario")
        if user_box.count() > 0 and not (user_box.first.input_value(timeout=1000) or "").strip():
            user_box.first.fill(user_email)
    except Exception:
        pass
    try:
        pass_box = page.locator('input[type="password"]')
        if pass_box.count() > 0 and not (pass_box.first.input_value(timeout=1000) or "").strip():
            pass_box.first.fill(user_password)
    except Exception:
        pass


def _wait_for_manual_login(
    context,
    page,
    user_email: str,
    user_password: str,
    timeout_sec: int = 120,
    emit_auth_event: bool = True,
):
    """Displays the login browser window and waits for an operator to complete sign-in / verification manually."""
    _bring_window_to_front(context, page)
    if emit_auth_event:
        print("===GLOBALAPP_AUTH_REQUIRED===", flush=True)
    log(
        f"GlobalApp requiere inicio de sesión / verificación humana en ventana visible "
        f"(esperando hasta {timeout_sec}s al operador)..."
    )

    prefilled = False
    deadline = time.monotonic() + timeout_sec
    while time.monotonic() < deadline:
        try:
            if page.is_closed():
                raise GlobalappAuthRequiredError(
                    "Se cerró la ventana de GlobalApp antes de completar el inicio de sesión."
                )
        except GlobalappAuthRequiredError:
            raise
        except Exception:
            raise GlobalappAuthRequiredError(
                "Se cerró la ventana de GlobalApp antes de completar el inicio de sesión."
            )

        if _is_globalapp_logged_in(page):
            print("===GLOBALAPP_AUTH_OK===", flush=True)
            log("Inicio de sesión manual en GlobalApp completado correctamente.")
            return

        if not prefilled and "/login" in (page.url or ""):
            try:
                if page.get_by_role("textbox", name="Ingrese su usuario").count() > 0:
                    _prefill_login_fields_if_empty(page, user_email, user_password)
                    prefilled = True
            except Exception:
                pass

        page.wait_for_timeout(500)

    raise GlobalappAuthRequiredError(
        f"GlobalApp requiere completar la verificación humana manualmente en la PC de Quirófano "
        f"(tiempo de espera de {timeout_sec}s agotado en {page.url})."
    )


def _login_globalapp(page, context, user_email: str, user_password: str, diagnostics: dict, action: str = "sync") -> dict:
    """Verifies active GlobalApp session first without hitting /login; escalates to visible human login if verification appears."""
    log("Verificando sesión activa en https://er.globalapp.ar/ ...")
    page.goto("https://er.globalapp.ar/", timeout=30000)

    # Check if persistent profile / restored cookies already have an active session (avoid hitting /login unnecessarily)
    for _ in range(12):
        page.wait_for_timeout(500)
        if _is_globalapp_logged_in(page):
            log("Sesión persistente activa en GlobalApp, omitiendo login.")
            print("===GLOBALAPP_AUTH_OK===", flush=True)
            return {"outcome": "reused", "had_challenge": False}
        try:
            if "/login" in (page.url or "") and (
                page.get_by_role("textbox", name="Ingrese su usuario").count() > 0
                or _has_human_verification_challenge(page)
            ):
                break
        except Exception:
            pass

    if "/login" not in (page.url or ""):
        log("Redirigiendo a https://er.globalapp.ar/login ...")
        page.goto("https://er.globalapp.ar/login", timeout=30000)
        page.wait_for_timeout(800)

    if action == "login":
        had_ch = _has_human_verification_challenge(page)
        _wait_for_manual_login(
            context,
            page,
            user_email,
            user_password,
            timeout_sec=180,
            emit_auth_event=True,
        )
        return {"outcome": "login_manual", "had_challenge": had_ch}

    # 2026-12-04: Turnstile rechaza este navegador automatizado. Sin sesión válida no se intenta login
    # (ni automático ni manual en esta ventana): se pide ingreso humano en la ventana Electron del Panel.
    raise GlobalappAuthRequiredError(
        "Sesión de GlobalApp vencida: hacé clic en el aviso rojo de GlobalApp del Panel para ingresar en la ventana de login."
    )

    # If GlobalApp already shows a CAPTCHA / human verification widget on /login, do NOT attempt automated submit
    if _has_human_verification_challenge(page):
        _wait_for_manual_login(
            context,
            page,
            user_email,
            user_password,
            timeout_sec=120,
            emit_auth_event=True,
        )
        return {"outcome": "login_manual", "had_challenge": True, "detail": "Verificación detectada antes de enviar login"}

    log("Iniciando sesión en https://er.globalapp.ar/login ...")
    _human_pause(page, 300, 800)
    page.get_by_role("textbox", name="Ingrese su usuario").fill(user_email)
    _human_pause(page, 250, 650)
    page.locator("input[type=\"password\"]").fill(user_password)
    _human_pause(page, 300, 750)
    page.get_by_role("button", name="Ingresar").click()

    # Wait up to 15s for navigation shell, a human verification challenge, or a login error modal
    nav_ready = False
    for _ in range(30):
        page.wait_for_timeout(500)
        if _is_globalapp_logged_in(page):
            nav_ready = True
            print("===GLOBALAPP_AUTH_OK===", flush=True)
            break

        if _has_human_verification_challenge(page):
            _wait_for_manual_login(
                context,
                page,
                user_email,
                user_password,
                timeout_sec=120,
                emit_auth_event=True,
            )
            return {"outcome": "login_manual", "had_challenge": True, "detail": "Verificación detectada tras enviar login"}

        modal_err = _extract_globalapp_modal_error(page)
        if modal_err:
            if re.search(r"captcha|turnstile|verific|human|robot|403|429|token", modal_err, re.I):
                log(f"GlobalApp solicitó verificación en login ({modal_err}). Pasando a login visible...")
                _wait_for_manual_login(
                    context,
                    page,
                    user_email,
                    user_password,
                    timeout_sec=120,
                    emit_auth_event=True,
                )
                return {"outcome": "login_manual", "had_challenge": True, "detail": modal_err[:200]}
            raise RuntimeError(f"GlobalApp rechazó el login: {modal_err}")

    if not nav_ready:
        if "/login" in (page.url or ""):
            log("El login no completó automáticamente en /login; solicitando verificación manual en ventana visible...")
            _wait_for_manual_login(
                context,
                page,
                user_email,
                user_password,
                timeout_sec=120,
                emit_auth_event=True,
            )
            return {"outcome": "login_manual", "had_challenge": True, "detail": "Login detenido en /login"}

        modal_err = _extract_globalapp_modal_error(page)
        net_tail = diagnostics["network_errors"][-1] if diagnostics and diagnostics.get("network_errors") else ""
        raise RuntimeError(
            f"Login en GlobalApp no completó en 15s (URL: {page.url})"
            + (f" | Modal: {modal_err}" if modal_err else "")
            + (f" | Red: {net_tail}" if net_tail else "")
        )

    return {"outcome": "login_auto", "had_challenge": False}


def _open_internacion_prestaciones(page, matching_row) -> bool:
    """Selects the matching internacion row and clicks the Prestaciones button (in-row or right-side toolbar)."""
    row_btn = matching_row.get_by_role("button", name=re.compile(r"Prestac", re.I))
    if row_btn.count() > 0:
        row_btn.first.click()
        return True
    matching_row.click()
    page.wait_for_timeout(400)
    page_btn = page.get_by_role("button", name=re.compile(r"Prestac", re.I))
    if page_btn.count() > 0:
        page_btn.first.click()
        return True
    return False


def _open_and_wait_prestaciones(page, matching_row, timeout_ms: int = 12000) -> str:
    """Opens Prestaciones and waits until the grid finishes loading (or a modal error appears) to avoid false empty reads."""
    if not _open_internacion_prestaciones(page, matching_row):
        return "Se encontró la internación pero no el botón 'Prestac.' en GlobalApp."

    page.wait_for_timeout(800)
    elapsed = 800
    stable_empty_ms = 0

    while elapsed <= timeout_ms:
        modal_err = _extract_globalapp_modal_error(page)
        if modal_err:
            log(f"[Arco en C] GlobalApp mostró modal al abrir Prestac.: {modal_err}")
            return f"GlobalApp: {modal_err}"

        try:
            header_visible = page.get_by_text(re.compile(r"Prestaciones de la Internaci", re.I)).count() > 0
            add_visible = page.get_by_role("main").get_by_role("button", name=re.compile(r"Agregar", re.I)).count() > 0
            loading_visible = page.locator(".vs-loading, [role='progressbar'], .loading-bar").count() > 0

            if (header_visible or add_visible) and not loading_visible:
                has_cells = page.get_by_role("gridcell").count() > 0
                has_empty_msg = page.get_by_text(re.compile(r"No hay datos|Sin prestaciones|No se encontraron", re.I)).count() > 0
                if has_cells or has_empty_msg:
                    page.wait_for_timeout(500)
                    return ""
                stable_empty_ms += 400
                if stable_empty_ms >= 2400:
                    return ""
            else:
                stable_empty_ms = 0
        except Exception:
            pass

        page.wait_for_timeout(400)
        elapsed += 400

    log("[Arco en C] Aviso: timeout esperando carga completa de grilla Prestaciones; se continúa con verificación.")
    return ""


def _trigger_pac_and_verify(page) -> tuple[bool, str | None]:
    """
    Clicks the PAC button, confirms any modal, and verifies the HTTP response
    of `send-to-pac` so 4xx/5xx rejections are never reported as success.
    """
    pac_responses = []

    def on_response(resp):
        try:
            if "send-to-pac" in (resp.url or ""):
                body = ""
                try:
                    body = resp.text()
                except Exception:
                    body = ""
                pac_responses.append({
                    "status": resp.status,
                    "url": resp.url,
                    "body": body,
                })
        except Exception:
            pass

    page.on("response", on_response)
    try:
        pac_btn = page.get_by_role("button", name=re.compile(r"PAC"))
        if pac_btn.count() == 0 or not pac_btn.first.is_visible():
            log("[Arco en C] Botón PAC no visible; se omite envío a PAC.")
            return True, None

        log("[Arco en C] Pulsando botón PAC a solicitud del checkbox en vivo...")
        _human_pause(page, 250, 600)
        pac_btn.first.click()
        page.wait_for_timeout(_jitter_ms(1100, 450))

        confirm_btn = page.get_by_role("button", name=re.compile(r"Aceptar|Confirmar|S[íi]", re.I))
        if confirm_btn.count() > 0 and confirm_btn.first.is_visible():
            _human_pause(page, 200, 500)
            confirm_btn.first.click()
            page.wait_for_timeout(_jitter_ms(1200, 400))
        else:
            page.wait_for_timeout(_jitter_ms(1500, 400))
    finally:
        try:
            page.remove_listener("response", on_response)
        except Exception:
            pass

    for r in pac_responses:
        if r["status"] >= 400:
            modal_err = _extract_globalapp_modal_error(page)
            detail = (r.get("body") or "").strip() or modal_err or f"HTTP {r['status']}"
            log(f"[Arco en C] GlobalApp rechazó PAC (HTTP {r['status']}): {detail}")
            return False, f"GlobalApp rechazó PAC (HTTP {r['status']}): {detail}"

    for r in pac_responses:
        if 200 <= r["status"] < 300:
            log(f"[Arco en C] PAC confirmado por GlobalApp (HTTP {r['status']}).")
            return True, None

    modal_err = _extract_globalapp_modal_error(page)
    if modal_err:
        log(f"[Arco en C] Modal de error tras pulsar PAC: {modal_err}")
        return False, f"GlobalApp PAC: {modal_err}"

    log("[Arco en C] Aviso: no se capturó respuesta HTTP send-to-pac tras pulsar PAC.")
    return True, None


def _select_best_internacion_row(page, dni: str, patient_name: str, log_prefix: str = "[Arco en C]"):
    """
    Scans all matching internacion rows for the patient and prioritizes:
    1. Open internaciones (no egreso date: <= 1 dd/mm/yyyy date in row_text)
    2. Highest NRO. INT. (most recent internacion)
    Returns (matching_row, discrepancy_error).
    """
    rows = page.locator("[role='row'], tbody tr, .vs-table--tbody-table tbody tr, tr")
    candidates = []
    discrepancy_error = None

    for i in range(rows.count()):
        row = rows.nth(i)
        try:
            row_text = row.inner_text().strip()
        except Exception:
            continue

        if not row_text or "No hay datos" in row_text or "Buscar" in row_text:
            continue

        is_match, reason, msg = validate_patient_identity(dni, patient_name, row_text)
        if is_match:
            m_nro = re.match(r"^\s*(\d+)", row_text)
            nro_int = int(m_nro.group(1)) if m_nro else -1
            dates_count = len(re.findall(r"\b\d{2}/\d{2}/\d{4}\b", row_text))
            is_open = dates_count <= 1
            candidates.append((is_open, nro_int, i, row))
        elif reason == "DISCREPANCY":
            discrepancy_error = msg

    if not candidates:
        return None, discrepancy_error

    if len(candidates) > 1:
        candidates.sort(key=lambda c: (c[0], c[1], c[2]), reverse=True)
        best = candidates[0]
        summary = [(c[1], "abierta" if c[0] else "egresada") for c in candidates]
        log(f"{log_prefix} Múltiples internaciones encontradas ({summary}); seleccionando NRO. INT. {best[1]} ({'abierta' if best[0] else 'egresada'}).")
        return best[3], None

    return candidates[0][3], None


def sync_arco_en_c_in_internaciones(page, payload: dict, diagnostics: dict = None) -> dict:
    """
    Automates registration of practice 340907 (Arco en C) inside Internaciones -> Prestaciones:
    - Filters by patient DNI (Nro. Documento).
    - Checks in situ if 340907 is already loaded to strictly prevent duplicate entries.
    - If not present: adds 340907 with Professional 121212 (Esp Especialista) and Gasto 121212 (Gas Gastos).
    - Saves and executes PAC action on the practice.
    """
    dni = str(payload.get("patientDni", "")).strip()
    patient_name = payload.get("patientName", "")
    if not dni:
        log("[Arco en C] No se proporcionó DNI del paciente para buscar internación.")
        return {"success": False, "error": "No se proporcionó DNI del paciente."}

    trigger_pac = bool(payload.get("triggerPac", False)) if "triggerPac" in payload else (payload.get("action") == "arco_en_c_only")
    log(f"[Arco en C] Buscando internación para DNI {dni} ({patient_name}) en Globalapp (triggerPac: {trigger_pac})...")
    try:
        # 1. Navegar al módulo Internaciones
        _human_pause(page, 250, 650)
        page.get_by_role("link", name="Internaciones").click()
        page.wait_for_timeout(_jitter_ms(1700, 600))
        page.get_by_role("button", name="Abrir").first.click()
        page.wait_for_timeout(_jitter_ms(2300, 600))

        # 2. Configurar filtro de búsqueda por "Nro. Documento"
        try:
            combos = page.locator("[id^='vs'][id$='__combobox']")
            if combos.count() > 0:
                combos.first.click()
                _human_pause(page, 300, 650)
                doc_opt = page.get_by_role("option", name="Nro. Documento")
                if doc_opt.count() > 0:
                    doc_opt.first.click()
                    _human_pause(page, 300, 650)
        except Exception as e:
            log(f"[Arco en C] Aviso seleccionando selector Nro. Documento: {e}")

        # 3. Llenar campo de búsqueda con el DNI
        search_box = page.get_by_role("textbox", name="Buscar internación...")
        if search_box.count() == 0:
            search_box = page.locator("input[placeholder*='Buscar'], input[placeholder*='internaci']").first
        
        if search_box.count() == 0:
            return {"success": False, "error": "No se encontró el buscador de internaciones."}

        search_box.click()
        _human_pause(page, 200, 500)
        search_box.fill(dni)
        _human_pause(page, 250, 650)

        page.get_by_role("button", name=re.compile(r"Buscar")).click()
        page.wait_for_timeout(_jitter_ms(2800, 700))

        # 4. DOBLE CHEQUEO ESTRICTO DE LA FILA EN LA GRILLA (DNI EXACTO + NOMBRE, PRIORIZANDO ABIERTA Y MAYOR NRO. INT.)
        matching_row, discrepancy_error = _select_best_internacion_row(page, dni, patient_name, "[Arco en C]")

        if discrepancy_error and not matching_row:
            log(f"[Arco en C] {discrepancy_error}")
            return {"success": False, "error": discrepancy_error}

        if not matching_row:
            log(f"[Arco en C] No se encontró internación para el DNI {dni} ({patient_name}) en GlobalApp.")
            return {"success": False, "error": f"No se encontró ninguna internación activa en GlobalApp para el DNI {dni} ({patient_name})."}

        prest_err = _open_and_wait_prestaciones(page, matching_row)
        if prest_err:
            return {"success": False, "error": prest_err}

        # 5. CONTROL ANTI-DUPLICADOS ESTRICTO EN SITIO
        grid_340907 = page.get_by_role("gridcell", name="340907")
        if grid_340907.count() > 0:
            log("[Arco en C] La práctica 340907 ya se encuentra cargada en la internación. Se omite para evitar duplicados.")
            pac_ok = True
            pac_err = None
            if trigger_pac:
                try:
                    grid_340907.first.click()
                    page.wait_for_timeout(500)
                    pac_ok, pac_err = _trigger_pac_and_verify(page)
                except Exception as e:
                    log(f"[Arco en C] Aviso asegurando PAC en registro previo: {e}")
                    pac_ok = False
                    pac_err = str(e)
            else:
                log("[Arco en C] Verificación al guardar ficha: práctica presente. NO se pulsa PAC (worklist solo al tildar checkbox).")

            try:
                salir_btn = page.get_by_role("main").get_by_role("button", name=re.compile(r"Salir", re.I))
                if salir_btn.count() > 0:
                    salir_btn.first.click()
            except Exception:
                pass
            if not pac_ok:
                return {"success": False, "alreadyExisted": True, "error": pac_err}
            return {"success": True, "alreadyExisted": True}

        # 6. Si no existe, agregar práctica 340907
        log("[Arco en C] Agregando nueva práctica 340907...")
        add_btn = page.get_by_role("main").get_by_role("button", name=re.compile(r"Agregar", re.I))
        if add_btn.count() == 0:
            modal_err = _extract_globalapp_modal_error(page)
            if modal_err:
                log(f"[Arco en C] GlobalApp mostró modal en Prestaciones: {modal_err}")
                return {"success": False, "error": f"GlobalApp: {modal_err}"}
            return {"success": False, "error": "No se encontró el botón Agregar en Prestaciones."}
        add_btn.first.click()
        page.wait_for_timeout(1800)

        # Fecha y Hora de la práctica
        surgery_date = payload.get("surgeryDate")
        if surgery_date:
            try:
                set_date_input_ddmmyyyy(page, page.get_by_role("textbox").nth(0), surgery_date)
            except Exception as e:
                log(f"[Arco en C] Aviso fecha de prestación: {e}")

        start_time = payload.get("startTime", "")
        if start_time:
            st_clean = start_time[:5]
            try:
                time_input = page.get_by_role("textbox").nth(1)
                time_input.click()
                time_input.fill("")
                time_input.fill(st_clean)
                time_input.press("Tab")
                page.wait_for_timeout(300)
                log(f"[Arco en C] Hora de prestación fijada en: {st_clean}")
            except Exception as e:
                log(f"[Arco en C] Aviso seteando hora de prestación: {e}")

        # Campo Código Práctica: 340907
        practice_input = page.get_by_role("textbox").nth(2)
        practice_input.click()
        practice_input.fill("340907")
        practice_input.press("Enter")
        page.wait_for_timeout(1000)

        # Profesional: 121212 -> seleccionar Esp Especialista
        prof_input = page.get_by_role("textbox").nth(4)
        prof_input.click()
        prof_input.fill("121212")
        prof_input.press("Enter")
        page.wait_for_timeout(800)
        esp_opt = page.get_by_text(re.compile(r"Esp\s+Especialista", re.I))
        if esp_opt.count() > 0:
            esp_opt.first.click()
            page.wait_for_timeout(500)

        # Concepto de Gasto: 121212 -> seleccionar Gas Gastos
        gasto_box = page.locator("div:nth-child(8) > div > .flex.space-x-2.items-center > .gmed-input-suggest > .flex.space-x-2 > .vs-component.vs-con-input-label.vs-input.w-30 > .vs-con-input > .vs-inputx")
        if gasto_box.count() == 0:
            gasto_box = page.locator(".vs-component.vs-con-input-label.vs-input.w-30 > .vs-con-input > .vs-inputx").last
        gasto_box.click()
        gasto_box.fill("121212")
        gasto_box.press("Enter")
        page.wait_for_timeout(800)
        gas_opt = page.get_by_text(re.compile(r"Gas\s+Gastos", re.I))
        if gas_opt.count() > 0:
            gas_opt.first.click()
            page.wait_for_timeout(500)

        # Pulsar botón Agregar (renglón)
        _human_pause(page, 300, 700)
        page.get_by_role("button", name="Agregar", exact=True).click()
        page.wait_for_timeout(_jitter_ms(1100, 450))

        # Pulsar Guardar y validar respuesta HTTP (bulk-create)
        save_responses = []

        def on_save_response(resp):
            try:
                url = resp.url or ""
                if "internaciones-prestaciones" in url and ("bulk-create" in url or resp.status >= 400):
                    body = ""
                    try:
                        body = resp.text()
                    except Exception:
                        body = ""
                    save_responses.append({"status": resp.status, "url": url, "body": body})
            except Exception:
                pass

        page.on("response", on_save_response)
        try:
            _human_pause(page, 300, 700)
            page.get_by_role("button", name="Guardar").click()
            page.wait_for_timeout(_jitter_ms(2300, 600))
        finally:
            try:
                page.remove_listener("response", on_save_response)
            except Exception:
                pass

        for r in save_responses:
            if r["status"] >= 400:
                modal_err = _extract_globalapp_modal_error(page)
                detail = (r.get("body") or "").strip() or modal_err or f"HTTP {r['status']}"
                log(f"[Arco en C] GlobalApp rechazó Guardar prestación (HTTP {r['status']}): {detail}")
                return {"success": False, "error": f"GlobalApp rechazó Guardar prestación (HTTP {r['status']}): {detail}"}

        # 7. Seleccionar fila 340907 y presionar PAC ÚNICAMENTE si trigger_pac es True (disparado desde checkbox)
        pac_ok = True
        pac_err = None
        if trigger_pac:
            cell_340907 = page.get_by_role("gridcell", name="340907")
            if cell_340907.count() > 0:
                _human_pause(page, 250, 600)
                cell_340907.first.click()
                page.wait_for_timeout(_jitter_ms(700, 400))

            pac_ok, pac_err = _trigger_pac_and_verify(page)
        else:
            log("[Arco en C] Práctica 340907 cargada con éxito. NO se pulsa PAC (guardado de ficha técnica).")

        # 8. Salir de Prestaciones
        try:
            salir_btn = page.get_by_role("main").get_by_role("button", name=re.compile(r"Salir", re.I))
            if salir_btn.count() > 0:
                salir_btn.first.click()
                page.wait_for_timeout(800)
        except Exception:
            pass

        if not pac_ok:
            return {"success": False, "created": True, "error": pac_err}

        log("[Arco en C] Carga completada con éxito.")
        return {"success": True, "created": True}

    except Exception as e:
        artifacts = _capture_error_artifacts(page, payload, "arco_en_c", str(e), exc=e, diagnostics=diagnostics)
        detail_parts = [str(e)]
        if artifacts.get("url"):
            detail_parts.append(f"URL: {artifacts['url']}")
        if artifacts.get("modal_error"):
            detail_parts.append(f"Modal: {artifacts['modal_error']}")
        if artifacts.get("log_file"):
            detail_parts.append(f"Log: {os.path.basename(artifacts['log_file'])}")
        return {
            "success": False,
            "error": " | ".join(detail_parts),
            "screenshot": artifacts.get("screenshot"),
            "log_file": artifacts.get("log_file"),
            "url": artifacts.get("url"),
        }

def revert_arco_en_c_in_internaciones(page, payload: dict, diagnostics: dict = None) -> dict:
    """
    Automates reverting/deleting practice 340907 (Arco en C) inside Internaciones -> Prestaciones:
    - Filters by patient DNI.
    - STRICT SECURITY RULE: Locates and selects ONLY the gridcell whose practice code is strictly 340907.
    - If 340907 is not found, does NOT click or delete anything.
    - If 340907 is found, clicks Eliminar and confirms deletion.
    """
    dni = str(payload.get("patientDni", "")).strip()
    patient_name = payload.get("patientName", "")
    if not dni:
        log("[Arco en C Revert] No se proporcionó DNI del paciente.")
        return {"success": False, "error": "No se proporcionó DNI del paciente."}

    log(f"[Arco en C Revert] Buscando internación para DNI {dni} ({patient_name}) para eliminar práctica 340907...")
    try:
        # 1. Navegar a Internaciones
        _human_pause(page, 250, 650)
        page.get_by_role("link", name="Internaciones").click()
        page.wait_for_timeout(_jitter_ms(1700, 600))
        page.get_by_role("button", name="Abrir").first.click()
        page.wait_for_timeout(_jitter_ms(2300, 600))

        # 2. Selector Nro. Documento
        try:
            combos = page.locator("[id^='vs'][id$='__combobox']")
            if combos.count() > 0:
                combos.first.click()
                _human_pause(page, 300, 650)
                doc_opt = page.get_by_role("option", name="Nro. Documento")
                if doc_opt.count() > 0:
                    doc_opt.first.click()
                    _human_pause(page, 300, 650)
        except Exception as e:
            log(f"[Arco en C Revert] Aviso selector Nro. Documento: {e}")

        # 3. Llenar campo de búsqueda con el DNI
        search_box = page.get_by_role("textbox", name="Buscar internación...")
        if search_box.count() == 0:
            search_box = page.locator("input[placeholder*='Buscar'], input[placeholder*='internaci']").first
        
        if search_box.count() == 0:
            return {"success": False, "error": "No se encontró el buscador de internaciones."}

        search_box.click()
        _human_pause(page, 200, 500)
        search_box.fill(dni)
        _human_pause(page, 250, 600)
        search_box.press("Enter")
        page.wait_for_timeout(_jitter_ms(2300, 600))

        # 4. DOBLE CHEQUEO ESTRICTO EN REVERSIÓN (DNI EXACTO + NOMBRE, PRIORIZANDO ABIERTA Y MAYOR NRO. INT.)
        matching_row, discrepancy_error = _select_best_internacion_row(page, dni, patient_name, "[Arco en C Revert]")

        if discrepancy_error and not matching_row:
            log(f"[Arco en C Revert] {discrepancy_error}")
            return {"success": False, "error": discrepancy_error}

        if not matching_row:
            log(f"[Arco en C Revert] No se encontró internación para el DNI {dni} ({patient_name}) en GlobalApp.")
            return {"success": False, "error": f"No se encontró ninguna internación activa en GlobalApp para DNI {dni} ({patient_name})."}

        prest_err = _open_and_wait_prestaciones(page, matching_row)
        if prest_err:
            return {"success": False, "error": prest_err}

        # 5. REGLA ESTRICTA DE SEGURIDAD:
        # Seleccionar ÚNICAMENTE la celda con el código exacto '340907'. Si no existe, no tocar nada.
        target_cell = page.get_by_role("gridcell", name="340907", exact=True)
        if target_cell.count() == 0:
            target_cell = page.locator("div[role='gridcell'], td").filter(has_text=re.compile(r"^340907$"))

        if target_cell.count() == 0:
            log("[Arco en C Revert] La práctica 340907 no existe en las prestaciones. No se realiza ninguna acción por seguridad.")
            try:
                salir_btn = page.get_by_role("main").get_by_role("button", name=re.compile(r"Salir", re.I))
                if salir_btn.count() > 0:
                    salir_btn.first.click()
            except Exception:
                pass
            return {"success": True, "notFound": True}

        log("[Arco en C Revert] Práctica 340907 localizada exclusivamente. Procediendo a eliminar...")
        target_cell.first.click()
        page.wait_for_timeout(800)

        del_btn = page.get_by_role("button", name=re.compile(r"Eliminar", re.I))
        if del_btn.count() == 0:
            return {"success": False, "error": "No se encontró botón Eliminar en prestaciones."}

        del_btn.first.click()
        page.wait_for_timeout(1000)

        # Confirmar en popup
        confirm_btn = page.get_by_role("button", name="Eliminar", exact=True)
        if confirm_btn.count() > 0 and confirm_btn.first.is_visible():
            confirm_btn.first.click()
            page.wait_for_timeout(1500)
            log("[Arco en C Revert] Práctica 340907 eliminada con éxito.")

        # Salir
        try:
            salir_btn = page.get_by_role("main").get_by_role("button", name=re.compile(r"Salir", re.I))
            if salir_btn.count() > 0:
                salir_btn.first.click()
                page.wait_for_timeout(800)
        except Exception:
            pass

        return {"success": True, "deleted": True}

    except Exception as e:
        artifacts = _capture_error_artifacts(page, payload, "arco_en_c_revert", str(e), exc=e, diagnostics=diagnostics)
        detail_parts = [str(e)]
        if artifacts.get("url"):
            detail_parts.append(f"URL: {artifacts['url']}")
        if artifacts.get("modal_error"):
            detail_parts.append(f"Modal: {artifacts['modal_error']}")
        if artifacts.get("log_file"):
            detail_parts.append(f"Log: {os.path.basename(artifacts['log_file'])}")
        return {
            "success": False,
            "error": " | ".join(detail_parts),
            "screenshot": artifacts.get("screenshot"),
            "log_file": artifacts.get("log_file"),
            "url": artifacts.get("url"),
        }

def _launch_persistent_context(p, profile_base_dir: str, show_browser: bool):
    """Launches a persistent headed context (minimized unless show_browser=True) preferring real Chrome/Edge."""
    last_err = None
    launch_args = ["--disable-blink-features=AutomationControlled"]
    if not show_browser:
        launch_args.extend([
            "--start-minimized",
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
        ])

    for channel in ("chrome", "msedge", None):
        suffix = f"_{channel}" if channel else ""
        profile_dir = os.path.join(profile_base_dir, f"globalapp_profile{suffix}")
        os.makedirs(profile_dir, exist_ok=True)
        kwargs = {
            "user_data_dir": profile_dir,
            "headless": False,
            "viewport": {"width": 1440, "height": 900},
            "locale": "es-AR",
            "timezone_id": "America/Argentina/Buenos_Aires",
            "args": launch_args,
        }
        if channel:
            kwargs["channel"] = channel
        try:
            ctx = p.chromium.launch_persistent_context(**kwargs)
            ctx.add_init_script("Object.defineProperty(navigator, 'webdriver', { get: () => undefined });")
            if not show_browser:
                try:
                    p0 = ctx.pages[0] if ctx.pages else ctx.new_page()
                    cdp = ctx.new_cdp_session(p0)
                    win = cdp.send("Browser.getWindowForTarget")
                    cdp.send("Browser.setWindowBounds", {
                        "windowId": win["windowId"],
                        "bounds": {"windowState": "minimized"},
                    })
                except Exception:
                    pass
            log(f"Navegador iniciado con perfil persistente (canal: {channel or 'chromium'}, minimizado={not show_browser}).")
            return ctx
        except Exception as e:
            last_err = e
    raise last_err


def run_sync(payload: dict):
    user_email = os.environ.get("GLOBALAPP_USER", "quirofano@correo.com")
    user_password = os.environ.get("GLOBALAPP_PASSWORD", "12345678")
    show_browser = bool(payload.get("showBrowser", False))
    action = payload.get("action", "sync")  # 'start', 'finish', 'sync', 'arco_en_c_only', or 'arco_en_c_revert'

    dni = str(payload.get("patientDni", "")).strip()
    patient_name = payload.get("patientName", "")
    surgery_date = payload.get("surgeryDate", datetime.now().strftime("%Y-%m-%d"))
    specialty = payload.get("specialty", "TRAUMATOLOGIA")
    arco_en_c = bool(payload.get("arcoEnC", False))
    arco_en_c_synced = bool(payload.get("arcoEnCSynced", False))
    run_log_path = _init_run_log(payload)
    started_at = time.monotonic()

    profile_base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    profile_base_dir = os.path.join(profile_base, "PanelCirugias")
    os.makedirs(profile_base_dir, exist_ok=True)
    session_file = _get_session_file_path(profile_base_dir)
    cloud_cookie = str(payload.get("cloudSessionCookie") or "").strip()

    with sync_playwright() as p:
        context = _launch_persistent_context(p, profile_base_dir, show_browser or action == "login")
        _restore_globalapp_session(context, session_file, cloud_cookie=cloud_cookie)
        page = context.pages[0] if context.pages else context.new_page()
        diagnostics = _attach_diagnostics(page)

        try:
            # KEEP-ALIVE (2026-12-04): renueva el JWT (TTL 3600s) navegando con la sesión vigente.
            # Nunca intenta loguear ni toca /login: si la sesión ya venció, reporta authRequired y sale.
            if action == "keepalive":
                log("Keep-alive: verificando sesión en https://er.globalapp.ar/ ...")
                page.goto("https://er.globalapp.ar/", timeout=30000)
                alive = False
                for _ in range(16):
                    page.wait_for_timeout(500)
                    if _is_globalapp_logged_in(page):
                        alive = True
                        break
                    if "/login" in (page.url or ""):
                        break
                if alive:
                    try:
                        _human_pause(page, 400, 900)
                        page.get_by_role("link", name="Quirofanos").click()
                        page.wait_for_timeout(_jitter_ms(2500, 600))
                    except Exception:
                        pass
                    ka_token, ka_tel = _save_globalapp_session(
                        context, page, session_file, auth_meta={"outcome": "reused", "had_challenge": False}
                    )
                    ka_res = {"success": True, "action": "keepalive", "mode": "keepalive_ok", "sessionTelemetry": ka_tel}
                    if ka_token:
                        ka_res["sessionToken"] = ka_token
                else:
                    ka_res = {
                        "success": False,
                        "action": "keepalive",
                        "authRequired": True,
                        "error": "Keep-alive: la sesión de GlobalApp ya venció; se requiere login humano.",
                    }
                ka_res["duration_ms"] = int((time.monotonic() - started_at) * 1000)
                _finalize_run_log(ka_res, ka_res["duration_ms"], diagnostics)
                print("===GLOBALAPP_RESULT_START===", flush=True)
                print(json.dumps(ka_res, ensure_ascii=False), flush=True)
                print("===GLOBALAPP_RESULT_END===", flush=True)
                return

            auth_meta = _login_globalapp(page, context, user_email, user_password, diagnostics, action=action)
            session_token, session_telemetry = _save_globalapp_session(context, page, session_file, auth_meta=auth_meta)

            result = {"success": True, "action": action, "sessionTelemetry": session_telemetry}
            if session_token:
                result["sessionToken"] = session_token

            if action == "login":
                result["mode"] = "login_completed"
                log("Sesión de GlobalApp verificada y guardada para sincronizaciones.")

            # 1. Si es únicamente sincronización de Arco en C (disparado tras 5s del checkbox)
            elif action == "arco_en_c_only":
                arco_res = sync_arco_en_c_in_internaciones(page, payload, diagnostics=diagnostics)
                result.update(arco_res)
                result["mode"] = "arco_en_c_only"

            # 2. Si es reversión/eliminación de Arco en C (disparado tras destildar el checkbox)
            elif action == "arco_en_c_revert":
                arco_res = revert_arco_en_c_in_internaciones(page, payload, diagnostics=diagnostics)
                result.update(arco_res)
                result["mode"] = "arco_en_c_revert"

            else:
                # Flujo normal de Quirófanos
                log("Ingresando al módulo Quirofanos...")
                _human_pause(page, 250, 650)
                page.get_by_role("link", name="Quirofanos").click()
                page.wait_for_timeout(_jitter_ms(1800, 600))
                page.get_by_role("button", name="Abrir").nth(1).click()
                page.wait_for_timeout(_jitter_ms(2300, 600))

                # Always check if the surgery already exists for this patient + date to avoid duplicates
                exists = find_existing_surgery_in_globalapp(page, dni, patient_name, surgery_date, specialty)

                if exists:
                    update_existing_surgery_in_globalapp(page, payload)
                    result["mode"] = "updated"
                else:
                    create_new_surgery_in_globalapp(page, payload)
                    result["mode"] = "created"

                if "internacionResult" in payload:
                    result["internacionResult"] = payload["internacionResult"]

                # Si está tildado Arco en C y aún no se sincronizó, procesarlo a continuación
                if arco_en_c and not arco_en_c_synced:
                    arco_res = sync_arco_en_c_in_internaciones(page, payload, diagnostics=diagnostics)
                    result["arcoEnCResult"] = arco_res
                # Si está destildado pero estaba sincronizado previamente, eliminarlo
                elif not arco_en_c and arco_en_c_synced:
                    arco_res = revert_arco_en_c_in_internaciones(page, payload, diagnostics=diagnostics)
                    result["arcoEnCRevertResult"] = arco_res

            # Refresh saved session in case GlobalApp renewed token during navigation
            if action != "login":
                refreshed_token, refreshed_tel = _save_globalapp_session(
                    context,
                    page,
                    session_file,
                    auth_meta={"outcome": auth_meta.get("outcome"), "had_challenge": auth_meta.get("had_challenge")},
                )
                if refreshed_token:
                    result["sessionToken"] = refreshed_token
                if refreshed_tel:
                    result["sessionTelemetry"] = refreshed_tel

            duration_ms = int((time.monotonic() - started_at) * 1000)
            result["duration_ms"] = duration_ms
            if run_log_path:
                result["run_log"] = run_log_path
            _finalize_run_log(result, duration_ms, diagnostics)

            print("===GLOBALAPP_RESULT_START===", flush=True)
            print(json.dumps(result, ensure_ascii=False), flush=True)
            print("===GLOBALAPP_RESULT_END===", flush=True)

        except Exception as e:
            duration_ms = int((time.monotonic() - started_at) * 1000)
            is_auth_required = isinstance(e, GlobalappAuthRequiredError)
            prev_meta = _read_saved_session_meta(session_file)
            prev_sid = str(prev_meta.get("session_id") or "")
            prev_login_at = prev_meta.get("login_at")
            prev_last_alive = prev_meta.get("last_alive_at")
            now_ts = time.time()
            err_telemetry = {
                "outcome": "challenge_required" if is_auth_required else "login_failed",
                "hadChallenge": is_auth_required or bool(re.search(r"captcha|turnstile|verific|429", str(e), re.I)),
                "hostName": socket.gethostname(),
                "detail": str(e)[:240],
            }
            if prev_sid and prev_login_at:
                try:
                    err_telemetry["previousSessionId"] = prev_sid
                    err_telemetry["previousSessionDurationSeconds"] = int(max(0, float(prev_last_alive or prev_login_at) - float(prev_login_at)))
                    err_telemetry["previousSessionElapsedSeconds"] = int(max(0, now_ts - float(prev_login_at)))
                except Exception:
                    pass
            artifacts = _capture_error_artifacts(page, payload, action or "run_sync", str(e), exc=e, diagnostics=diagnostics)
            detail_parts = [str(e)]
            if artifacts.get("url"):
                detail_parts.append(f"URL: {artifacts['url']}")
            if artifacts.get("modal_error"):
                detail_parts.append(f"Modal: {artifacts['modal_error']}")
            err_res = {
                "success": False,
                "action": action,
                "authRequired": is_auth_required,
                "sessionTelemetry": err_telemetry,
                "error": " | ".join(detail_parts),
                "screenshot": artifacts.get("screenshot"),
                "log_file": artifacts.get("log_file"),
                "run_log": run_log_path,
                "url": artifacts.get("url"),
                "duration_ms": duration_ms,
            }
            _finalize_run_log(err_res, duration_ms, diagnostics)
            print("===GLOBALAPP_RESULT_START===", flush=True)
            print(json.dumps(err_res, ensure_ascii=False), flush=True)
            print("===GLOBALAPP_RESULT_END===", flush=True)
            sys.exit(1)
        finally:
            try:
                context.close()
            except Exception:
                pass

if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Uso: python globalapp_scraper.py '<json_payload>'", file=sys.stderr)
        sys.exit(1)

    raw_arg = sys.argv[1]
    if os.path.exists(raw_arg):
        with open(raw_arg, "r", encoding="utf-8") as f:
            data = json.load(f)
    else:
        data = json.loads(raw_arg)

    run_sync(data)

