//
// SandboxWalletModel.swift
// x369
//
// State and actions behind the sandbox wallet sheet: open a test account,
// add test money, pay another account by ID, and show history.
//

import Foundation
import Observation

@MainActor
@Observable
final class SandboxWalletModel {
    private(set) var serverURL: String
    private(set) var apiKey: String
    private(set) var asset: SandboxAsset
    private(set) var account: SandboxAccount?
    private(set) var entries: [SandboxEntry] = []
    private(set) var busy = false
    var message: String?
    var error: String?

    @ObservationIgnored private let store: SandboxWalletStore
    @ObservationIgnored private let ownerId: String
    @ObservationIgnored private var accountId: String?
    @ObservationIgnored private let transport: SandboxPaymentsAPI.Transport?

    init(store: SandboxWalletStore = SandboxWalletStore(), transport: SandboxPaymentsAPI.Transport? = nil) {
        let config = store.load()
        self.store = store
        self.transport = transport
        self.serverURL = config.serverURL
        self.apiKey = config.apiKey
        self.ownerId = config.ownerId
        self.accountId = config.accountId
        self.asset = config.asset
    }

    var hasServer: Bool { !serverURL.isEmpty && !apiKey.isEmpty }
    var hasAccount: Bool { accountId != nil }

    func saveServer(_ serverURL: String, apiKey: String) {
        self.serverURL = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        self.apiKey = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        store.saveServer(self.serverURL, apiKey: self.apiKey)
        error = nil
    }

    func openAccount(_ asset: SandboxAsset) async {
        await perform(success: "Account opened") { api in
            let account = try await api.openAccount(ownerId: self.ownerId, asset: asset)
            self.asset = asset
            self.accountId = account.id
            self.store.saveAccount(account.id, asset: asset)
            try await self.load(api, accountId: account.id)
        }
    }

    func refresh() async {
        guard let accountId else { return }
        await perform(success: nil) { api in
            try await self.load(api, accountId: accountId)
        }
    }

    func addTestMoney(_ amountText: String) async {
        await perform(success: "Test money added") { api in
            let accountId = try self.requireAccount()
            let amount = try self.requireAmount(amountText)
            _ = try await api.deposit(accountId: accountId, amount: amount, idempotencyKey: UUID().uuidString)
            try await self.load(api, accountId: accountId)
        }
    }

    /// Returns true when the payment went through.
    @discardableResult
    func pay(to recipient: String, amount amountText: String, note: String) async -> Bool {
        var paid = false
        await perform(success: "Payment sent") { api in
            let accountId = try self.requireAccount()
            let amount = try self.requireAmount(amountText)
            let to = recipient.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !to.isEmpty else {
                throw SandboxAPIError(code: "invalid_request", message: "Enter the account ID to pay")
            }
            guard to != accountId else {
                throw SandboxAPIError(code: "invalid_request", message: "You can't pay your own account")
            }
            _ = try await api.pay(
                fromAccountId: accountId,
                toAccountId: to,
                amount: amount,
                description: note.trimmingCharacters(in: .whitespacesAndNewlines),
                idempotencyKey: UUID().uuidString
            )
            paid = true
            try await self.load(api, accountId: accountId)
        }
        return paid
    }

    func forgetAccount() {
        accountId = nil
        account = nil
        entries = []
        message = nil
        error = nil
        store.saveAccount(nil, asset: asset)
    }

    // MARK: - Helpers

    private func load(_ api: SandboxPaymentsAPI, accountId: String) async throws {
        let account = try await api.account(id: accountId)
        let entries = try await api.entries(accountId: accountId)
        self.account = account
        self.entries = entries.reversed()
        if let asset = account.sandboxAsset { self.asset = asset }
    }

    private func requireAccount() throws -> String {
        guard let accountId else {
            throw SandboxAPIError(code: "no_account", message: "Open a test account first")
        }
        return accountId
    }

    private func requireAmount(_ text: String) throws -> String {
        guard let amount = SandboxMoney.normalize(text, asset: asset) else {
            throw SandboxAPIError(code: "invalid_amount", message: "Enter an amount like 12.50")
        }
        return amount
    }

    private func makeAPI() -> SandboxPaymentsAPI? {
        guard hasServer, let url = URL(string: serverURL), url.scheme != nil else { return nil }
        if let transport {
            return SandboxPaymentsAPI(baseURL: url, apiKey: apiKey, transport: transport)
        }
        return SandboxPaymentsAPI(baseURL: url, apiKey: apiKey)
    }

    private func perform(success: String?, _ work: (SandboxPaymentsAPI) async throws -> Void) async {
        guard let api = makeAPI() else {
            error = "Enter the sandbox server address and API key first"
            return
        }
        busy = true
        message = nil
        error = nil
        defer { busy = false }
        do {
            try await work(api)
            message = success
        } catch let failure as SandboxAPIError {
            error = Self.friendly(failure)
        } catch {
            self.error = "Can't reach the sandbox server. Check the address and that it is running."
        }
    }

    static func friendly(_ failure: SandboxAPIError) -> String {
        switch failure.code {
        case "insufficient_funds": return "Not enough money in this account"
        case "unauthorized": return "The API key was not accepted"
        case "account_not_found": return "That account ID doesn't exist on this server"
        case "asset_mismatch": return "Both accounts must use the same currency for now"
        default: return failure.message
        }
    }
}
