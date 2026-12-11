// The Swift of `extern native "AlloEngine"` (modules/AlloEngine/AlloEngine.bloom): engines by handle over the C ABI
// of the engine's static library (`packages/engine/include/allo_engine.h`, built for iOS as an xcframework by
// `packages/engine/scripts/build-ios.sh` into this folder). The C functions are declared here by their symbol names, so
// the module needs no bridging header; `bloom build ios` links the xcframework into every module that imports
// `AlloEngine`. Calls run on one actor, off the main thread.
import Foundation

@_silgen_name("allo_engine_new") private func allo_engine_new() -> OpaquePointer?
@_silgen_name("allo_engine_from_state") private func allo_engine_from_state(_ state: UnsafePointer<CChar>) -> OpaquePointer?
@_silgen_name("allo_engine_handle")
private func allo_engine_handle(_ engine: OpaquePointer, _ request: UnsafePointer<CChar>) -> UnsafeMutablePointer<CChar>?
@_silgen_name("allo_engine_string_free") private func allo_engine_string_free(_ text: UnsafeMutablePointer<CChar>)
@_silgen_name("allo_engine_free") private func allo_engine_free(_ engine: OpaquePointer)

struct AlloEngineError: Error, CustomStringConvertible {
  let description: String
}

/// The engines of the app, by handle. An actor: one call at a time, off the main thread.
actor AlloEngines {
  static let shared = AlloEngines()
  private var engines: [Int: OpaquePointer] = [:]
  private var next = 1

  private func keep(_ pointer: OpaquePointer?) throws -> Int {
    guard let pointer else { throw AlloEngineError(description: "AlloEngine: the state does not decode") }
    let handle = next
    next += 1
    engines[handle] = pointer
    return handle
  }

  func create() throws -> Int { try keep(allo_engine_new()) }

  func fromState(_ state: String) throws -> Int { try state.withCString { try keep(allo_engine_from_state($0)) } }

  func handle(_ handle: Int, _ request: String) -> String {
    guard let engine = engines[handle] else { return #"{"error":{"code":"invalid_state","message":"no engine"}}"# }
    return request.withCString { req in
      guard let reply = allo_engine_handle(engine, req) else {
        return #"{"error":{"code":"invalid_state","message":"no reply"}}"#
      }
      defer { allo_engine_string_free(reply) }
      return String(cString: reply)
    }
  }

  func free(_ handle: Int) -> Bool {
    guard let engine = engines.removeValue(forKey: handle) else { return false }
    allo_engine_free(engine)
    return true
  }
}

// The functions the program's `extern native "AlloEngine"` calls answer, by their bare names (as Kotlin's top-level
// functions do on Android): `bloom build ios` copies this file into each module that imports the native module.
nonisolated func engineCreate() async throws -> Int { try await AlloEngines.shared.create() }
nonisolated func engineFromState(_ state: String) async throws -> Int { try await AlloEngines.shared.fromState(state) }
nonisolated func engineHandle(_ handle: Int, _ request: String) async throws -> String {
  await AlloEngines.shared.handle(handle, request)
}
nonisolated func engineFree(_ handle: Int) async throws -> Bool { await AlloEngines.shared.free(handle) }
