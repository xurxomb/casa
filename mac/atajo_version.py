#!/usr/bin/env python3
"""Crea el atajo «MiHOME versión» (~/DVR/casa/MiHOME versión.shortcut) para los iPhone y iPad de casa.
Lee la versión del sistema, el modelo y el nombre, y se los manda al agente del Mac por la wifi (puerto 34500)."""
import os, plistlib, subprocess, sys, tempfile, uuid

IP = sys.argv[1] if len(sys.argv) > 1 else '192.168.1.40'
SALIDA = os.path.expanduser('~/DVR/casa/MiHOME versión.shortcut')
acts, campos = [], []
for clave, detalle in (('v', 'System Version'), ('m', 'Device Model'), ('n', 'Device Name')):
    u = str(uuid.uuid4()).upper()
    acts.append({'WFWorkflowActionIdentifier': 'is.workflow.actions.getdevicedetails', 'WFWorkflowActionParameters': {'UUID': u, 'WFDeviceDetail': detalle}})
    campos.append({'WFItemType': 0, 'WFKey': {'Value': {'string': clave}, 'WFSerializationType': 'WFTextTokenString'},
                   'WFValue': {'Value': {'string': '￼', 'attachmentsByRange': {'{0, 1}': {'OutputName': 'Device Details', 'OutputUUID': u, 'Type': 'ActionOutput'}}},
                               'WFSerializationType': 'WFTextTokenString'}})
acts.append({'WFWorkflowActionIdentifier': 'is.workflow.actions.downloadurl', 'WFWorkflowActionParameters': {
    'UUID': str(uuid.uuid4()).upper(), 'WFURL': f'http://{IP}:34500/version', 'WFHTTPMethod': 'POST', 'WFHTTPBodyType': 'JSON', 'ShowHeaders': False,
    'WFJSONValues': {'Value': {'WFDictionaryFieldValueItems': campos}, 'WFSerializationType': 'WFDictionaryFieldValue'}}})
atajo = {'WFWorkflowActions': acts, 'WFWorkflowClientVersion': '2607.0.2', 'WFWorkflowMinimumClientVersion': 900, 'WFWorkflowMinimumClientVersionString': '900',
         'WFWorkflowIcon': {'WFWorkflowIconStartColor': 4282601983, 'WFWorkflowIconGlyphNumber': 59511}, 'WFWorkflowImportQuestions': [], 'WFWorkflowInputContentItemClasses': [],
         'WFWorkflowOutputContentItemClasses': [], 'WFWorkflowTypes': [], 'WFQuickActionSurfaces': [], 'WFWorkflowHasShortcutInputVariables': False}
with tempfile.TemporaryDirectory() as d:
    f = os.path.join(d, 'a.shortcut')
    plistlib.dump(atajo, open(f, 'wb'), fmt=plistlib.FMT_BINARY)
    r = subprocess.run(['shortcuts', 'sign', '--mode', 'anyone', '--input', f, '--output', SALIDA], capture_output=True, text=True)
print(SALIDA if r.returncode == 0 and os.path.exists(SALIDA) else 'No se pudo firmar: ' + r.stderr[-300:])
