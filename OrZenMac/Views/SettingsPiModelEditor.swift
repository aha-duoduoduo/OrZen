import OrZenKit
import SwiftUI

struct PiModel: Decodable, Sendable, Identifiable, Equatable {
    var id: String
    var name: String
    var contextWindow: Int?
    var maxTokens: Int?
    var reasoning: Bool
    var image: Bool
    var entry: String?
    var known: Bool?

    var detail: String {
        if known == false { return String(localized: "参数按默认") }
        var parts: [String] = []
        if let contextWindow { parts.append(Self.tokens(contextWindow)) }
        if reasoning { parts.append(String(localized: "思考")) }
        if image { parts.append(String(localized: "图片")) }
        return parts.joined(separator: " · ")
    }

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

    static func tokens(_ count: Int) -> String {
        if count >= 1_000_000 {
            let millions = (Double(count) / 1_000_000 * 10).rounded() / 10
            return millions == millions.rounded() ? "\(Int(millions))M" : "\(millions)M"
        }
        return count % 1024 == 0 ? "\(count / 1024)K" : "\(count / 1000)K"
    }

    static func grouped(_ count: Int) -> String {
        count.formatted(.number.locale(Locale(identifier: "en_US")))
    }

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

    private func update(_ change: (inout PiModel) -> Void) {
        change(&model)
        model.known = nil
    }

    private func label(_ text: LocalizedStringKey) -> some View {
        Text(text).font(.orzenUI).foregroundStyle(Color(Theme.t2)).gridColumnAlignment(.trailing)
    }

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
