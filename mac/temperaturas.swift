// Casa · temperaturas del Mac (chip y batería) desde sus sensores internos, sin sudo.
// Usa el mismo sistema de eventos HID con el que macOS lee sus sensores térmicos.
//   compilar: swiftc -O temperaturas.swift -o ~/DVR/casa/temperaturas
//   salida:   {"chip": 41.2, "bateria": 30.5, "ssd": 35.0}   (máximo de cada grupo, en °C)
import Foundation
import IOKit

@_silgen_name("IOHIDEventSystemClientCreate") func hidCliente(_ a: CFAllocator?) -> Unmanaged<AnyObject>?
@_silgen_name("IOHIDEventSystemClientSetMatching") func hidFiltra(_ c: AnyObject, _ m: CFDictionary) -> Int32
@_silgen_name("IOHIDEventSystemClientCopyServices") func hidServicios(_ c: AnyObject) -> Unmanaged<CFArray>?
@_silgen_name("IOHIDServiceClientCopyProperty") func hidPropiedad(_ s: AnyObject, _ k: CFString) -> Unmanaged<AnyObject>?
@_silgen_name("IOHIDServiceClientCopyEvent") func hidEvento(_ s: AnyObject, _ t: Int64, _ o: Int32, _ x: Int64) -> Unmanaged<AnyObject>?
@_silgen_name("IOHIDEventGetFloatValue") func hidValor(_ e: AnyObject, _ f: Int32) -> Double

let TEMPERATURA: Int64 = 15
var grupos: [String: Double] = [:]
if let c = hidCliente(kCFAllocatorDefault)?.takeRetainedValue() {
    _ = hidFiltra(c, ["PrimaryUsagePage": 0xff00, "PrimaryUsage": 5] as CFDictionary)
    for s in (hidServicios(c)?.takeRetainedValue() as? [AnyObject]) ?? [] {
        guard let nombre = hidPropiedad(s, "Product" as CFString)?.takeRetainedValue() as? String,
              let ev = hidEvento(s, TEMPERATURA, 0, 0)?.takeRetainedValue() else { continue }
        let v = hidValor(ev, Int32(TEMPERATURA << 16))
        guard v > 0, v < 130 else { continue }
        let n = nombre.lowercased()
        let g = n.contains("tdie") || n.contains("tdev") || n.contains("soc") ? "chip"
              : n.contains("battery") || n.contains("gas gauge") ? "bateria"
              : n.contains("nand") ? "ssd" : nil
        if let g = g { grupos[g] = max(grupos[g] ?? 0, (v * 10).rounded() / 10) }
    }
}
if let j = try? JSONSerialization.data(withJSONObject: grupos, options: [.sortedKeys]) {
    FileHandle.standardOutput.write(j)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}
