import OrZenKit
import SwiftUI

private struct PiOffered: Decodable, Sendable {
    var models: [PiModel]
    /// Pi's catalog was reached, so what it knows is filled in.
    var catalog: Bool
}

/// What the provider's service offers that it does not have yet, found as typed; an ID nothing
/// listed matches is added as typed.
struct PiAddModels: View {
    var provider: String
    var source: HostModel
    var present: Set<String>
    var add: (PiModel) -> Void
    @State private var query = ""
    @State private var offered: [PiModel] = []
    @State private var catalog = true
    @State private var loading = true
    @State private var error: String?
    @State private var adding = false

    private var typed: String { query.trimmingCharacters(in: .whitespaces) }

    private var shown: [PiModel] {
        offered.filter { !present.contains($0.id) && (typed.isEmpty || $0.id.localizedCaseInsensitiveContains(typed) || $0.name.localizedCaseInsensitiveContains(typed)) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField("", text: $query).textFieldStyle(.plain).inputBox(String(localized: "搜索，或输入模型 ID"), empty: query.isEmpty)
                .onSubmit { if shown.count == 1 { add(shown[0]) } else if shown.isEmpty { addTyped() } }
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(shown) { model in
                        Button { add(model) } label: {
                            HStack(spacing: 10) {
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(verbatim: model.name).font(.orzenUI).foregroundStyle(Color(Theme.t1)).lineLimit(1)
                                    if model.name != model.id {
                                        Text(verbatim: model.id).font(.orzenMeta).foregroundStyle(Color(Theme.t3)).lineLimit(1)
                                    }
                                }
                                Spacer(minLength: 8)
                                Text(verbatim: model.detail).font(.orzenMeta).foregroundStyle(Color(Theme.t3)).lineLimit(1)
                            }
                            .padding(.horizontal, 10).frame(height: 40)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    if !typed.isEmpty && shown.isEmpty && !present.contains(typed) {
                        Button(action: addTyped) {
                            HStack {
                                Text("添加“\(typed)”").font(.orzenUI).foregroundStyle(Color(Theme.t1)).lineLimit(1)
                                Spacer()
                                if adding { ProgressView().controlSize(.small) }
                            }
                            .padding(.horizontal, 10).frame(height: 40)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(adding)
                    }
                    if let error {
                        Text(verbatim: error).font(.orzenMeta).foregroundStyle(Color(Theme.fail)).padding(10)
                    } else if !loading && shown.isEmpty && typed.isEmpty {
                        Text("都已添加").font(.orzenMeta).foregroundStyle(Color(Theme.t3)).padding(10)
                    }
                }
            }
            .frame(height: 300)
            .overlay { if loading { ProgressView().controlSize(.small) } }
            if !catalog {
                Text("连不上 Pi 的模型资料，参数按默认").font(.orzenMeta).foregroundStyle(Color(Theme.t3))
            }
        }
        .padding(12)
        .frame(width: 380)
        .task { await load() }
    }

    private func load() async {
        do {
            let answer: PiOffered = try await source.request("pi-config.offered", ["name": .string(provider)])
            offered = answer.models
            catalog = answer.catalog
        } catch {
            self.error = error.localizedDescription
        }
        loading = false
    }

    /// The typed ID, made into an entry by the machine as one it lists would be.
    private func addTyped() {
        let id = typed
        guard !id.isEmpty, !present.contains(id), !adding else { return }
        adding = true
        Task {
            defer { adding = false }
            do {
                let answer: PiOffered = try await source.request("pi-config.offered", ["name": .string(provider), "id": .string(id)])
                if let model = answer.models.first {
                    add(model)
                    query = ""
                }
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}
