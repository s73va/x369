//
// SandboxPaymentsAPI.swift
// x369
//
// Client for the x369 sandbox backend (backend/ in this repo). Sandbox only:
// the backend holds test money in memory and uses one shared API key.
//

import Foundation

struct SandboxAccount: Codable, Equatable, Sendable {
    let id: String
    let ownerId: String
    let asset: String
    let name: String?
    let balance: String
    let createdAt: String

    var sandboxAsset: SandboxAsset? { SandboxAsset(rawValue: asset) }
}

struct SandboxEntry: Codable, Equatable, Sendable, Identifiable {
    let transferId: String
    let amount: String
    let balanceAfter: String
    let createdAt: String

    var id: String { transferId + "/" + amount }
}

struct SandboxTransfer: Codable, Equatable, Sendable {
    let id: String
    let description: String?
}

struct SandboxAPIError: Error, Equatable, Sendable {
    let code: String
    let message: String
}

struct SandboxPaymentsAPI: Sendable {
    typealias Transport = @Sendable (URLRequest) async throws -> (Data, URLResponse)

    let baseURL: URL
    let apiKey: String
    private let transport: Transport

    init(
        baseURL: URL,
        apiKey: String,
        transport: @escaping Transport = { request in try await URLSession.shared.data(for: request) }
    ) {
        self.baseURL = baseURL
        self.apiKey = apiKey
        self.transport = transport
    }

    func health() async throws -> Bool {
        struct Health: Decodable { let status: String }
        let health: Health = try await send("GET", "/health")
        return health.status == "ok"
    }

    func openAccount(ownerId: String, asset: SandboxAsset) async throws -> SandboxAccount {
        try await send("POST", "/v1/accounts", body: ["ownerId": ownerId, "asset": asset.code])
    }

    func account(id: String) async throws -> SandboxAccount {
        try await send("GET", "/v1/accounts/\(Self.pathSegment(id))")
    }

    func entries(accountId: String) async throws -> [SandboxEntry] {
        struct Entries: Decodable { let entries: [SandboxEntry] }
        let result: Entries = try await send("GET", "/v1/accounts/\(Self.pathSegment(accountId))/entries")
        return result.entries
    }

    func deposit(accountId: String, amount: String, idempotencyKey: String) async throws -> SandboxTransfer {
        try await send(
            "POST", "/v1/sandbox/deposits",
            body: ["accountId": accountId, "amount": amount],
            idempotencyKey: idempotencyKey
        )
    }

    func pay(
        fromAccountId: String,
        toAccountId: String,
        amount: String,
        description: String?,
        idempotencyKey: String
    ) async throws -> SandboxTransfer {
        var body = ["fromAccountId": fromAccountId, "toAccountId": toAccountId, "amount": amount]
        if let description, !description.isEmpty { body["description"] = description }
        return try await send("POST", "/v1/payments", body: body, idempotencyKey: idempotencyKey)
    }

    // MARK: - Plumbing

    private func send<T: Decodable>(
        _ method: String,
        _ path: String,
        body: [String: String]? = nil,
        idempotencyKey: String? = nil
    ) async throws -> T {
        guard let url = Self.url(base: baseURL, path: path) else {
            throw SandboxAPIError(code: "invalid_server", message: "The server address is not valid")
        }
        var request = URLRequest(url: url, timeoutInterval: 15)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        if let idempotencyKey {
            request.setValue(idempotencyKey, forHTTPHeaderField: "Idempotency-Key")
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
        }

        let (data, response) = try await transport(request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            if let failure = try? JSONDecoder().decode(ErrorBody.self, from: data) {
                throw SandboxAPIError(code: failure.error.code, message: failure.error.message)
            }
            throw SandboxAPIError(code: "http_\(status)", message: "The server answered with status \(status)")
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    /// The backend's error shape: `{"error": {"code": "…", "message": "…"}}`.
    private struct ErrorBody: Decodable {
        struct Detail: Decodable {
            let code: String
            let message: String
        }
        let error: Detail
    }

    static func url(base: URL, path: String) -> URL? {
        var root = base.absoluteString
        while root.hasSuffix("/") { root.removeLast() }
        return URL(string: root + path)
    }

    private static func pathSegment(_ value: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}
