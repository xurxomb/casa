// Casa · lector de los sensores Qingping por Bluetooth (solo escucha: no se conecta a ellos).
// Los Qingping anuncian temperatura, humedad y batería cada pocos segundos en los «datos de servicio»
// 0xFDCD. Este programa escucha N segundos e imprime un JSON con lo último de cada sensor.
//   Va dentro de una app mínima («Casa Qingping», sin ventana) para que macOS pueda pedir el permiso de Bluetooth:
//     A=~/DVR/casa/Casa\ Qingping.app; mkdir -p $A/Contents/MacOS; cp qingping.plist $A/Contents/Info.plist
//     swiftc -O qingping.swift -o $A/Contents/MacOS/qingping && codesign -s - -f --deep $A
//   La lanza cada 5 min su servicio (com.xurxo.qingping): Casa\ Qingping.app/Contents/MacOS/qingping 25 ~/DVR/casa/qingping.json
//   Sin archivo de salida, imprime el JSON.
import CoreBluetooth
import Foundation

final class Escucha: NSObject, CBCentralManagerDelegate {
    var cm: CBCentralManager!
    var vistos: [String: [String: Any]] = [:]
    var estado = "desconocido"

    override init() {
        super.init()
        cm = CBCentralManager(delegate: self, queue: nil)
    }

    func centralManagerDidUpdateState(_ c: CBCentralManager) {
        switch c.state {
        case .poweredOn:
            estado = "ok"
            c.scanForPeripherals(withServices: nil, options: [CBCentralManagerScanOptionAllowDuplicatesKey: true])
        case .unauthorized: estado = "sin_permiso"
        case .poweredOff: estado = "apagado"
        case .unsupported: estado = "no_soportado"
        default: estado = "otro"
        }
    }

    func centralManager(_ c: CBCentralManager, didDiscover p: CBPeripheral, advertisementData ad: [String: Any], rssi: NSNumber) {
        guard let sd = ad[CBAdvertisementDataServiceDataKey] as? [CBUUID: Data],
              let d = sd[CBUUID(string: "FDCD")], d.count >= 8 else { return }
        let b = [UInt8](d)
        let mac = (2..<8).reversed().map { String(format: "%02x", b[$0]) }.joined(separator: ":")
        var o: [String: Any] = vistos[mac] ?? [:]
        o["mac"] = mac
        o["tipo"] = Int(b[1])
        o["rssi"] = rssi.intValue
        o["nombre"] = (ad[CBAdvertisementDataLocalNameKey] as? String) ?? p.name ?? ""
        o["ts"] = Int(Date().timeIntervalSince1970)
        var i = 8
        while i + 2 <= b.count {
            let t = b[i], n = Int(b[i + 1]), v = i + 2
            if v + n > b.count { break }
            switch (t, n) {
            case (0x01, 4):   // temperatura (décimas de °C, con signo) y humedad (décimas de %)
                o["t"] = Double(Int16(bitPattern: UInt16(b[v]) | UInt16(b[v + 1]) << 8)) / 10
                o["h"] = Double(UInt16(b[v + 2]) | UInt16(b[v + 3]) << 8) / 10
            case (0x02, 1): o["bat"] = Int(b[v])
            case (0x07, 2): o["kpa"] = Double(UInt16(b[v]) | UInt16(b[v + 1]) << 8) / 10
            default: break
            }
            i = v + n
        }
        vistos[mac] = o
    }
}

let segundos = Double(CommandLine.arguments.dropFirst().first ?? "") ?? 25
let e = Escucha()
// la cola principal tiene que estar en marcha para recibir los avisos del Bluetooth
DispatchQueue.main.asyncAfter(deadline: .now() + segundos) {
    let salida: [String: Any] = ["estado": e.estado, "sensores": Array(e.vistos.values)]
    if let j = try? JSONSerialization.data(withJSONObject: salida, options: [.sortedKeys]) {
        let args = CommandLine.arguments
        if args.count > 2 {
            try? j.write(to: URL(fileURLWithPath: args[2]), options: .atomic)
        } else {
            FileHandle.standardOutput.write(j)
            FileHandle.standardOutput.write("\n".data(using: .utf8)!)
        }
    }
    exit(0)
}
dispatchMain()
