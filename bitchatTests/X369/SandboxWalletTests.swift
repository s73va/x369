//
// SandboxWalletTests.swift
// x369
//
// Amount parsing, the sandbox API client and the wallet model, against a fake
// transport. Synthetic data only.
//

import Foundation
import Testing
@testable import bitchat

struct SandboxMoneyTests {
    @Test(arguments: [
        ("12", "12.00"), ("12.5", "12.50"), ("12.50", "12.50"), (" 0.01 ", "0.01"),
        ("007.10", "7.10"), ("100000000.99", "100000000.99")
    ])
    func normalizesValidAmounts(input: String, expected: String) {
        #expect(SandboxMoney.normalize(input, asset: .gbp) == expected)
    }

    @Test(arguments: ["", "0", "0.00", "-1", "1.234", "1.", ".5", "1,50", "abc", "1e3", "1.2.3", "١٢"])
    func rejectsInvalidAmounts(input: String) {
        #expect(SandboxMoney.normalize(input, asset: .usd) == nil)
    }

    @Test func displaysWithSymbolAndSign() {
        #expect(SandboxMoney.display("25.50", asset: .gbp) == "£25.50")
        #expect(SandboxMoney.display("-25.50", asset: .usd) == "-$25.50")
        #expect(SandboxMoney.signedDisplay("25.50", asset: .gbp) == "+£25.50")
        #expect(SandboxMoney.signedDisplay("-1.00", asset: .gbp) == "-£1.00")
    }
}

/// Records requests and answers with canned responses, in order.
private actor FakeServer {
    struct Reply {
        let status: Int
        let json: String
    }

    private var replies: [Reply]
    private(set) var requests: [URLRequest] = []

    init(_ replies: [Reply]) {
        self.replies = replies
    }

    func handle(_ request: URLRequest) throws -> (Data, URLResponse) {
        requests.append(request)
        guard !replies.isEmpty else { throw URLError(.cannotConnectToHost) }
        let reply = replies.removeFirst()
        let response = HTTPURLResponse(url: request.url!, statusCode: reply.status, httpVersion: nil, headerFields: nil)!
        return (Data(reply.json.utf8), response)
    }

    nonisolated var transport: SandboxPaymentsAPI.Transport {
        { request in try await self.handle(request) }
    }
}

private let accountA = "11111111-1111-4111-8111-111111111111"
private let accountB = "22222222-2222-4222-8222-222222222222"

private func accountJSON(_ id: String, balance: String) -> String {
    #"{"id":"\#(id)","ownerId":"owner-test","asset":"GBP","name":null,"balance":"\#(balance)","createdAt":"2026-01-01T10:00:00.000Z"}"#
}

private func bodyJSON(_ request: URLRequest) -> [String: String] {
    guard let data = request.httpBody,
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: String]
    else { return [:] }
    return object
}

struct SandboxPaymentsAPITests {
    private let base = URL(string: "http://127.0.0.1:8080/")!

    @Test func paySendsKeyIdempotencyAndBody() async throws {
        let server = FakeServer([.init(status: 201, json: #"{"id":"t-1","description":"lunch","postings":[]}"#)])
        let api = SandboxPaymentsAPI(baseURL: base, apiKey: "test-key", transport: server.transport)

        let transfer = try await api.pay(
            fromAccountId: accountA, toAccountId: accountB, amount: "25.50",
            description: "lunch", idempotencyKey: "idem-1"
        )

        #expect(transfer.id == "t-1")
        let request = try #require(await server.requests.first)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.absoluteString == "http://127.0.0.1:8080/v1/payments")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-key")
        #expect(request.value(forHTTPHeaderField: "Idempotency-Key") == "idem-1")
        #expect(bodyJSON(request) == [
            "fromAccountId": accountA, "toAccountId": accountB, "amount": "25.50", "description": "lunch"
        ])
    }

    @Test func readsAccountAndEntries() async throws {
        let server = FakeServer([
            .init(status: 200, json: accountJSON(accountA, balance: "74.50")),
            .init(status: 200, json: #"{"entries":[{"transferId":"t-1","amount":"-25.50","balanceAfter":"74.50","createdAt":"2026-01-01T10:05:00.000Z"}]}"#)
        ])
        let api = SandboxPaymentsAPI(baseURL: base, apiKey: "k", transport: server.transport)

        let account = try await api.account(id: accountA)
        let entries = try await api.entries(accountId: accountA)

        #expect(account.balance == "74.50")
        #expect(account.sandboxAsset == .gbp)
        #expect(entries.map(\.amount) == ["-25.50"])
        let paths = await server.requests.map { $0.url?.path }
        #expect(paths == ["/v1/accounts/\(accountA)", "/v1/accounts/\(accountA)/entries"])
        #expect(await server.requests.allSatisfy { $0.value(forHTTPHeaderField: "Idempotency-Key") == nil })
    }

    @Test func mapsServerErrors() async {
        let server = FakeServer([.init(status: 422, json: #"{"error":{"code":"insufficient_funds","message":"Not enough"}}"#)])
        let api = SandboxPaymentsAPI(baseURL: base, apiKey: "k", transport: server.transport)

        await #expect(throws: SandboxAPIError(code: "insufficient_funds", message: "Not enough")) {
            _ = try await api.deposit(accountId: accountA, amount: "1.00", idempotencyKey: "i")
        }
    }

    @Test func percentEncodesAccountIdsInPaths() async throws {
        let server = FakeServer([.init(status: 200, json: accountJSON("a/b", balance: "0.00"))])
        let api = SandboxPaymentsAPI(baseURL: base, apiKey: "k", transport: server.transport)
        _ = try await api.account(id: "a/b")
        #expect(await server.requests.first?.url?.absoluteString == "http://127.0.0.1:8080/v1/accounts/a%2Fb")
    }
}

@MainActor
struct SandboxWalletModelTests {
    private func makeStore() -> SandboxWalletStore {
        let suite = "x369.sandboxWalletTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        return SandboxWalletStore(defaults: defaults)
    }

    @Test func asksForServerBeforeAnyCall() async {
        let server = FakeServer([])
        let model = SandboxWalletModel(store: makeStore(), transport: server.transport)
        model.saveServer("http://127.0.0.1:8080", apiKey: "")

        await model.openAccount(.gbp)

        #expect(model.error == "Enter the sandbox server address and API key first")
        #expect(await server.requests.isEmpty)
    }

    @Test func opensAccountAndRemembersIt() async {
        let store = makeStore()
        let server = FakeServer([
            .init(status: 201, json: accountJSON(accountA, balance: "0.00")),
            .init(status: 200, json: accountJSON(accountA, balance: "0.00")),
            .init(status: 200, json: #"{"entries":[]}"#)
        ])
        let model = SandboxWalletModel(store: store, transport: server.transport)
        model.saveServer("http://127.0.0.1:8080", apiKey: "test-key")

        await model.openAccount(.gbp)

        #expect(model.error == nil)
        #expect(model.message == "Account opened")
        #expect(model.account?.id == accountA)
        #expect(store.load().accountId == accountA)
        #expect(store.load().apiKey == "test-key")
    }

    @Test func payRefreshesBalanceAndRejectsBadInput() async {
        let store = makeStore()
        store.saveServer("http://127.0.0.1:8080", apiKey: "test-key")
        store.saveAccount(accountA, asset: .gbp)
        let server = FakeServer([
            .init(status: 201, json: #"{"id":"t-1","description":null,"postings":[]}"#),
            .init(status: 200, json: accountJSON(accountA, balance: "74.50")),
            .init(status: 200, json: #"{"entries":[]}"#)
        ])
        let model = SandboxWalletModel(store: store, transport: server.transport)

        #expect(await model.pay(to: accountB, amount: "1.234", note: "") == false)
        #expect(model.error == "Enter an amount like 12.50")
        #expect(await model.pay(to: accountA, amount: "1.00", note: "") == false)
        #expect(model.error == "You can't pay your own account")
        #expect(await server.requests.isEmpty)

        #expect(await model.pay(to: " \(accountB) ", amount: "25.5", note: "lunch") == true)
        #expect(model.message == "Payment sent")
        #expect(model.account?.balance == "74.50")
        let request = await server.requests.first
        #expect(request.map(bodyJSON)?["amount"] == "25.50")
        #expect(request.map(bodyJSON)?["toAccountId"] == accountB)
    }

    @Test func explainsInsufficientFundsAndUnreachableServer() async {
        let store = makeStore()
        store.saveServer("http://127.0.0.1:8080", apiKey: "test-key")
        store.saveAccount(accountA, asset: .gbp)
        let server = FakeServer([.init(status: 422, json: #"{"error":{"code":"insufficient_funds","message":"x"}}"#)])
        let model = SandboxWalletModel(store: store, transport: server.transport)

        await model.pay(to: accountB, amount: "5", note: "")
        #expect(model.error == "Not enough money in this account")

        await model.refresh()  // no replies left: the fake server is "down"
        #expect(model.error == "Can't reach the sandbox server. Check the address and that it is running.")
    }
}

@MainActor
struct SandboxWalletCommandTests {
    @Test func walletCommandIsSuggestedAndOpensTheSheet() async {
        #expect(CommandInfo.all(isGeoPublic: false, isGeoDM: false).contains(.wallet))
        #expect(CommandInfo.all(isGeoPublic: true, isGeoDM: false).contains(.wallet))
        #expect(CommandInfo.wallet.placeholder == nil)

        let processor = CommandProcessor(
            contextProvider: nil, meshService: nil,
            identityManager: MockIdentityManager(MockKeychain())
        )
        let posted = PostCount()
        let token = NotificationCenter.default.addObserver(
            forName: .x369OpenSandboxWallet, object: nil, queue: nil
        ) { _ in posted.increment() }
        defer { NotificationCenter.default.removeObserver(token) }

        let result = processor.process("/wallet")
        guard case .handled = result else {
            Issue.record("Expected /wallet to be handled, got \(result)")
            return
        }
        #expect(posted.value == 1)
    }

    @Test func helpListsWalletInsteadOfPay() {
        let help = CommandProcessor.helpText
        #expect(!help.contains("/pay"))
        #expect(help.contains("/wallet"))
        let lines = help.components(separatedBy: "\n")
        let walletIndex = lines.firstIndex(where: { $0.hasPrefix("/wallet") })
        let helpIndex = lines.firstIndex(where: { $0.hasPrefix("/help") })
        #expect(walletIndex != nil && helpIndex != nil && walletIndex! < helpIndex!)
    }

    @Test func payLineRemovalKeepsOtherLines() {
        let text = "commands:\n/msg x\n/pay <token> — y\n/help — z"
        #expect(CommandProcessor.withoutPayLine(text)
            == "commands:\n/msg x\n/wallet — x369 sandbox wallet (test money)\n/help — z")
    }
}

/// Thread-safe counter for notifications observed during a test.
private final class PostCount: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0

    func increment() {
        lock.lock()
        count += 1
        lock.unlock()
    }

    var value: Int {
        lock.lock()
        defer { lock.unlock() }
        return count
    }
}
