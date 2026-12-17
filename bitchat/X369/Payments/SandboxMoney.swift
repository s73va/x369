//
// SandboxMoney.swift
// x369
//
// Exact amount handling for the sandbox wallet. Amounts travel to and from the
// backend as decimal strings and are never parsed through floating point.
//

import Foundation

/// Assets the sandbox backend accepts today. Others are switched off server-side.
enum SandboxAsset: String, CaseIterable, Codable, Sendable, Identifiable {
    case gbp = "GBP"
    case usd = "USD"

    var id: String { rawValue }
    var code: String { rawValue }
    var decimals: Int { 2 }
    var symbol: String {
        switch self {
        case .gbp: return "£"
        case .usd: return "$"
        }
    }
}

enum SandboxMoney {
    /// Returns `text` as a canonical decimal string for `asset` ("12.5" -> "12.50"),
    /// or nil if it is not a positive amount with at most the asset's decimals.
    static func normalize(_ text: String, asset: SandboxAsset) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespaces)
        let parts = trimmed.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 1 || parts.count == 2 else { return nil }
        let whole = parts[0]
        let fraction = parts.count == 2 ? parts[1] : ""
        guard isDigits(whole) else { return nil }
        if parts.count == 2 {
            guard isDigits(fraction) else { return nil }
        }
        guard fraction.count <= asset.decimals else { return nil }

        let paddedFraction = fraction + String(repeating: "0", count: asset.decimals - fraction.count)
        let trimmedWhole = String(whole.drop(while: { $0 == "0" }))
        let canonicalWhole = trimmedWhole.isEmpty ? "0" : trimmedWhole
        let isPositive = canonicalWhole != "0" || paddedFraction.contains(where: { $0 != "0" })
        guard isPositive else { return nil }
        return asset.decimals == 0 ? canonicalWhole : "\(canonicalWhole).\(paddedFraction)"
    }

    /// "-12.50" -> "-£12.50". Display only.
    static func display(_ amount: String, asset: SandboxAsset) -> String {
        let negative = amount.hasPrefix("-")
        let body = negative ? String(amount.dropFirst()) : amount
        return (negative ? "-" : "") + asset.symbol + body
    }

    /// Adds a "+" to positive history amounts so incoming money stands out.
    static func signedDisplay(_ amount: String, asset: SandboxAsset) -> String {
        amount.hasPrefix("-") ? display(amount, asset: asset) : "+" + display(amount, asset: asset)
    }

    private static func isDigits(_ text: String) -> Bool {
        !text.isEmpty && text.unicodeScalars.allSatisfy { $0.value >= 48 && $0.value <= 57 }
    }
}
