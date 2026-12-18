//
// SandboxWalletStore.swift
// x369
//
// Remembers the sandbox server, key and this phone's test account. Sandbox
// only: the key is a shared test key for a throwaway server, never a real
// credential, so plain UserDefaults is acceptable here. A real wallet must
// keep credentials in the keychain.
//

import Foundation

struct SandboxWalletConfig: Equatable, Sendable {
    var serverURL: String
    var apiKey: String
    var ownerId: String
    var accountId: String?
    var asset: SandboxAsset
}

struct SandboxWalletStore {
    /// The iOS Simulator reaches the computer it runs on at 127.0.0.1.
    static let defaultServer = "http://127.0.0.1:8080"

    private enum Key {
        static let server = "x369.sandboxWallet.server"
        static let apiKey = "x369.sandboxWallet.apiKey"
        static let ownerId = "x369.sandboxWallet.ownerId"
        static let accountId = "x369.sandboxWallet.accountId"
        static let asset = "x369.sandboxWallet.asset"
    }

    let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    func load() -> SandboxWalletConfig {
        let ownerId: String
        if let saved = defaults.string(forKey: Key.ownerId), !saved.isEmpty {
            ownerId = saved
        } else {
            ownerId = UUID().uuidString.lowercased()
            defaults.set(ownerId, forKey: Key.ownerId)
        }
        return SandboxWalletConfig(
            serverURL: defaults.string(forKey: Key.server) ?? Self.defaultServer,
            apiKey: defaults.string(forKey: Key.apiKey) ?? "",
            ownerId: ownerId,
            accountId: defaults.string(forKey: Key.accountId),
            asset: defaults.string(forKey: Key.asset).flatMap(SandboxAsset.init(rawValue:)) ?? .gbp
        )
    }

    func saveServer(_ serverURL: String, apiKey: String) {
        defaults.set(serverURL, forKey: Key.server)
        defaults.set(apiKey, forKey: Key.apiKey)
    }

    func saveAccount(_ accountId: String?, asset: SandboxAsset) {
        defaults.set(accountId, forKey: Key.accountId)
        defaults.set(asset.rawValue, forKey: Key.asset)
    }
}
