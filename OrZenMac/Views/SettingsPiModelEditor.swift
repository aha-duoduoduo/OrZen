import OrZenKit
import SwiftUI

/// A model of a Pi provider as the page shows it (`pi-config.models`, `pi-config.offered`).
struct PiModel: Decodable, Sendable, Identifiable, Equatable {
    var id: String
    var name: String
    var contextWindow: Int?
    var maxTokens: Int?
    var reasoning: Bool
    var image: Bool
    /// One to add: its entry as the machine made it, and whether Pi's catalog knew the model.
    var entry: String?
    var known: Bool?

    /// Its window, whether it thinks and whether it takes images; one Pi does not know takes Pi's defaults.
    var detail: String {
        if known == false { return String(localized: "参数按默认") }
        var parts: [String] = []
        if let contextWindow { parts.append(Self.tokens(contextWindow)) }
        if reasoning { parts.append(String(localized: "思考")) }
        if image { parts.append(String(localized: "图片")) }
        return parts.joined(separator: " · ")
    }

    /// What differs from `base`, as `pi-config.setModels` takes it: a number taken out is null.
    func changes(from base: PiModel) -> [String: JSONValue] {
        var changes: [String: JSONValue] = [:]
        let number = { (value: Int?) in value.map { JSONValue.number(Double($0)) } ?? .null }
        if name != base.name { changes["name"] = .string(name) }
        if contextWindow != base.contextWindow { changes["contextWindow"] = number(contextWindow) }
        if maxTokens != base.maxTokens { changes["maxTokens"] = number(maxTokens) }
        if reasoning != base.reasoning { changes["reasoning"] = .bool(reasoning) }
        if image != base.image { changes["image"] = .bool(image) }
        return changes
    }

    /// 1,048,576 is 1M, 262,144 is 256K, 272,000 is 272K.
    static func tokens(_ count: Int) -> String {
        if count >= 1_000_000 {
            let millions = (Double(count) / 1_000_000 * 10).rounded() / 10
            return millions == millions.rounded() ? "\(Int(millions))M" : "\(millions)M"
        }
        return count % 1024 == 0 ? "\(count / 1024)K" : "\(count / 1000)K"
    }

    /// 1048576 as 1,048,576, which the field reads back.
    static func grouped(_ count: Int) -> String {
        count.formatted(.number.locale(Locale(identifier: "en_US")))
    }

    /// A count of tokens as typed: digits, with separators or a K or M after them; empty is none,
    /// for Pi's default. Nil when it is not one.
    static func count(_ text: String) -> Int?? {
        var digits = text.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: ",", with: "").replacingOccurrences(of: "_", with: "")
        if digits.isEmpty { return .some(nil) }
        var scale = 1
        if let last = digits.last?.lowercased(), last == "k" || last == "m" {
            scale = last == "k" ? 1000 : 1_000_000
            digits.removeLast()
        }
        guard let value = Double(digits), value > 0, let count = Int(exactly: (value * Double(scale)).rounded()) else { return nil }
        return .some(count)
    }
}

/// A model's own settings: its name, how much it reads and writes, whether it thinks and takes images.
struct PiModelEditor: View {
    @Binding var model: PiModel
    @State private var window = ""
    @State private var output = ""

    var body: some View {
        Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 10) {
            GridRow {
                label("名称")
                TextField("", text: Binding(get: { model.name == model.id ? "" : model.name }, set: { typed in update { $0.name = typed.isEmpty ? $0.id : typed } }))
                    .textFieldStyle(.plain).inputBox(model.id, empty: model.name == model.id)
            }
            GridRow {
                label("上下文")
                number($window, placeholder: String(localized: "默认 128,000")) { count in update { $0.contextWindow = count } }
            }
            GridRow {
                label("最大输出")
                number($output, placeholder: String(localized: "默认 16,384")) { count in update { $0.maxTokens = count } }
            }
            GridRow {
                label("思考")
                Toggle("", isOn: Binding(get: { model.reasoning }, set: { on in update { $0.reasoning = on } })).toggleStyle(.switch).labelsHidden()
            }
            GridRow {
                label("图片")
                Toggle("", isOn: Binding(get: { model.image }, set: { on in update { $0.image = on } })).toggleStyle(.switch).labelsHidden()
            }
        }
        .padding(16)
        .frame(width: 320)
        .onAppear {
            window = model.contextWindow.map(PiModel.grouped) ?? ""
            output = model.maxTokens.map(PiModel.grouped) ?? ""
        }
    }

    /// A change of the user's: the model then says what it is, not that Pi does not know it.
    private func update(_ change: (inout PiModel) -> Void) {
        change(&model)
        model.known = nil
    }

    private func label(_ text: LocalizedStringKey) -> some View {
        Text(text).font(.orzenUI).foregroundStyle(Color(Theme.t2)).gridColumnAlignment(.trailing)
    }

    /// Kept as typed; the model takes it once it reads as a count, and it stays red until then.
    private func number(_ text: Binding<String>, placeholder: String, set: @escaping (Int?) -> Void) -> some View {
        let valid = PiModel.count(text.wrappedValue) != nil
        return TextField("", text: Binding(get: { text.wrappedValue }, set: { typed in
            text.wrappedValue = typed
            if let count = PiModel.count(typed) { set(count) }
        }))
        .textFieldStyle(.plain).foregroundStyle(Color(valid ? Theme.t1 : Theme.fail))
        .inputBox(placeholder, empty: text.wrappedValue.isEmpty)
    }
}
