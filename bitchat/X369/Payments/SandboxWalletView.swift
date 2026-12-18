//
// SandboxWalletView.swift
// x369
//
// The x369 sandbox wallet sheet, opened with /wallet. Test money only.
//
// The copy is English-only sandbox text, so it uses verbatim strings rather
// than catalog keys; it moves into the string catalog when the wallet ships.
//

import SwiftUI
#if os(iOS)
import UIKit
#else
import AppKit
#endif

extension Notification.Name {
    /// Posted by the `/wallet` command; the root view presents the wallet sheet.
    static let x369OpenSandboxWallet = Notification.Name("x369.openSandboxWallet")
}

private enum Copy {
    static let title = "x369 wallet"
    static let notice = "Sandbox: test money only, nothing real moves."
    static let done = "Done"
    static let serverHeader = "Sandbox server"
    static let serverField = "Server address"
    static let keyField = "API key"
    static let save = "Save"
    static let change = "Change"
    static let openHeader = "Open a test account"
    static let balance = "Balance"
    static let accountId = "Account ID"
    static let copyId = "Copy ID"
    static let refresh = "Refresh"
    static let useDifferent = "Use a different account"
    static let topUpHeader = "Add test money"
    static let add = "Add"
    static let payHeader = "Pay someone"
    static let payTo = "Their account ID"
    static let amount = "Amount"
    static let note = "Note (optional)"
    static let review = "Review payment"
    static let send = "Send"
    static let cancel = "Cancel"
    static let history = "History"
    static let noHistory = "No payments yet"
}

struct SandboxWalletView: View {
    @Environment(\.dismiss) private var dismiss
    @State private var model: SandboxWalletModel
    @State private var editingServer = false
    @State private var serverDraft = ""
    @State private var keyDraft = ""
    @State private var topUp = "100.00"
    @State private var payTo = ""
    @State private var payAmount = ""
    @State private var payNote = ""
    @State private var confirming = false

    init(model: SandboxWalletModel = SandboxWalletModel()) {
        _model = State(initialValue: model)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text(verbatim: Copy.notice)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                    if let error = model.error {
                        Text(verbatim: error)
                            .foregroundStyle(.red)
                            .accessibilityIdentifier("x369.wallet.error")
                    }
                    if let message = model.message {
                        Text(verbatim: message)
                            .foregroundStyle(.green)
                            .accessibilityIdentifier("x369.wallet.message")
                    }
                }
                serverSection
                if model.hasServer && !editingServer {
                    if model.hasAccount {
                        accountSection
                        topUpSection
                        paySection
                        historySection
                    } else {
                        openAccountSection
                    }
                }
            }
            .navigationTitle(Copy.title)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(Copy.done) { dismiss() }
                }
            }
            .task {
                serverDraft = model.serverURL
                keyDraft = model.apiKey
                editingServer = !model.hasServer
                await model.refresh()
            }
        }
    }

    // MARK: - Sections

    @ViewBuilder
    private var serverSection: some View {
        Section(Copy.serverHeader) {
            if editingServer {
                TextField(Copy.serverField, text: $serverDraft)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    .keyboardType(.URL)
                    #endif
                    .accessibilityIdentifier("x369.wallet.server")
                SecureField(Copy.keyField, text: $keyDraft)
                    .accessibilityIdentifier("x369.wallet.apiKey")
                Button(Copy.save) {
                    model.saveServer(serverDraft, apiKey: keyDraft)
                    editingServer = false
                    Task { await model.refresh() }
                }
                .disabled(serverDraft.trimmingCharacters(in: .whitespaces).isEmpty
                    || keyDraft.trimmingCharacters(in: .whitespaces).isEmpty)
                .accessibilityIdentifier("x369.wallet.save")
            } else {
                HStack {
                    Text(verbatim: model.serverURL)
                        .font(.footnote)
                        .lineLimit(1)
                    Spacer()
                    Button(Copy.change) {
                        serverDraft = model.serverURL
                        keyDraft = model.apiKey
                        editingServer = true
                    }
                    .buttonStyle(.borderless)
                }
            }
        }
    }

    private var openAccountSection: some View {
        Section(Copy.openHeader) {
            ForEach(SandboxAsset.allCases) { asset in
                Button(asset.code + " account") {
                    Task { await model.openAccount(asset) }
                }
                .disabled(model.busy)
                .accessibilityIdentifier("x369.wallet.open.\(asset.code)")
            }
        }
    }

    @ViewBuilder
    private var accountSection: some View {
        Section {
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: Copy.balance)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text(verbatim: SandboxMoney.display(model.account?.balance ?? "0.00", asset: model.asset))
                    .font(.system(size: 34, weight: .semibold, design: .rounded))
                    .accessibilityIdentifier("x369.wallet.balance")
            }
            if let account = model.account {
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: Copy.accountId)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text(verbatim: account.id)
                        .font(.system(.footnote, design: .monospaced))
                        .textSelection(.enabled)
                        .accessibilityIdentifier("x369.wallet.accountId")
                }
                HStack {
                    Button(Copy.copyId) { Self.copyToPasteboard(account.id) }
                        .buttonStyle(.bordered)
                    Spacer()
                    Button(Copy.refresh) { Task { await model.refresh() } }
                        .buttonStyle(.borderless)
                        .disabled(model.busy)
                        .accessibilityIdentifier("x369.wallet.refresh")
                }
            }
            Button(Copy.useDifferent, role: .destructive) { model.forgetAccount() }
                .font(.footnote)
        }
    }

    private var topUpSection: some View {
        Section(Copy.topUpHeader) {
            HStack {
                TextField(model.asset.code + " amount", text: $topUp)
                    #if os(iOS)
                    .keyboardType(.decimalPad)
                    #endif
                    .accessibilityIdentifier("x369.wallet.topUp")
                Button(Copy.add) { Task { await model.addTestMoney(topUp) } }
                    .buttonStyle(.borderedProminent)
                    .disabled(model.busy)
                    .accessibilityIdentifier("x369.wallet.add")
            }
        }
    }

    @ViewBuilder
    private var paySection: some View {
        let amount = SandboxMoney.normalize(payAmount, asset: model.asset)
        let recipient = payTo.trimmingCharacters(in: .whitespacesAndNewlines)
        Section(Copy.payHeader) {
            TextField(Copy.payTo, text: $payTo)
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
                .font(.system(.body, design: .monospaced))
                .accessibilityIdentifier("x369.wallet.payTo")
            TextField(Copy.amount + " (" + model.asset.code + ")", text: $payAmount)
                #if os(iOS)
                .keyboardType(.decimalPad)
                #endif
                .accessibilityIdentifier("x369.wallet.payAmount")
            TextField(Copy.note, text: $payNote)
                .accessibilityIdentifier("x369.wallet.payNote")
            if confirming, let amount {
                Text(verbatim: "Send \(SandboxMoney.display(amount, asset: model.asset)) to \(recipient.prefix(8))…? Payments can't be cancelled once sent.")
                    .font(.footnote)
                HStack {
                    Button(Copy.send) {
                        Task {
                            let paid = await model.pay(to: recipient, amount: amount, note: payNote)
                            confirming = false
                            if paid {
                                payAmount = ""
                                payNote = ""
                            }
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(model.busy)
                    .accessibilityIdentifier("x369.wallet.send")
                    Button(Copy.cancel) { confirming = false }
                        .buttonStyle(.borderless)
                }
            } else {
                Button(Copy.review) { confirming = true }
                    .disabled(amount == nil || recipient.isEmpty || model.busy)
                    .accessibilityIdentifier("x369.wallet.review")
            }
        }
    }

    private var historySection: some View {
        Section(Copy.history) {
            if model.entries.isEmpty {
                Text(verbatim: Copy.noHistory)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(model.entries) { entry in
                    HStack {
                        Text(verbatim: String(entry.createdAt.prefix(16)).replacingOccurrences(of: "T", with: " "))
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                        Spacer()
                        Text(verbatim: SandboxMoney.signedDisplay(entry.amount, asset: model.asset))
                            .font(.system(.body, design: .monospaced))
                    }
                }
            }
        }
    }

    private static func copyToPasteboard(_ text: String) {
        #if os(iOS)
        UIPasteboard.general.string = text
        #else
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #endif
    }
}
