//
// X369Features.swift
// x369
//
// Switches for bitchat features that the x369 payments build hides until they
// fit a regulated product. Each one is read where the feature is offered to the
// user, so the underlying code and its tests stay in place.
//

enum X369Features {
    /// bitchat's built-in Cashu ecash wallet and the `/pay` suggestion.
    /// Off: x369 payments go through the backend ledger instead of bearer
    /// tokens. Typing `/pay` still works for now; only the entry points are hidden.
    static let cashuWallet = false

    /// The x369 sandbox wallet, opened with `/wallet`. It talks to the sandbox
    /// backend (backend/) with test money only.
    static let sandboxWallet = true
}
