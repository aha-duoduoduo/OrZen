import Foundation
import Observation
import OrZenKit

/// Questions the agent asks, answered in the composer one at a time: by a choice, by what is
/// written in the composer, or both, and sent together once the last is answered.
@MainActor @Observable
final class QuestionAnswering {
    let itemId: String
    let questions: [QuestionModel]
    private(set) var step = 0
    private(set) var chosen: [String: Set<String>] = [:]
    /// A choice of one was just made: it shows for a moment before the next question, or the answer.
    private(set) var moving = false
    /// The answers went: the composer lets the questions go while the Host takes them; back
    /// should they not get there.
    var sent = false
    /// What was written for each question left, put back when it is returned to.
    @ObservationIgnored private var written: [String: String] = [:]
    @ObservationIgnored private let answer: (JSONValue) -> Void
    /// The composer's words, read when a question is left; and set for the question come to.
    @ObservationIgnored var typed: () -> String = { "" }
    @ObservationIgnored var write: (String) -> Void = { _ in }

    init(itemId: String, questions: [QuestionModel], answer: @escaping (JSONValue) -> Void) {
        self.itemId = itemId
        self.questions = questions
        self.answer = answer
    }

    var current: QuestionModel { questions[min(step, questions.count - 1)] }
    var isLast: Bool { step >= questions.count - 1 }
    /// Where it is among several.
    var counter: String? { questions.count > 1 ? "\(min(step, questions.count - 1) + 1) / \(questions.count)" : nil }

    func isChosen(_ label: String) -> Bool { chosen[current.id, default: []].contains(label) }

    /// Something chosen or written: the composer's button goes on with it.
    func canGoOn(writing: String) -> Bool {
        !chosen[current.id, default: []].isEmpty || !writing.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// One of several is marked or unmarked; a choice of one goes on at once.
    func choose(_ label: String) {
        let id = current.id
        if current.multiSelect {
            var set = chosen[id, default: []]
            if set.contains(label) { set.remove(label) } else { set.insert(label) }
            chosen[id] = set
            return
        }
        guard !moving else { return }
        chosen[id] = [label]
        moving = true
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(180))
            moving = false
            goOn()
        }
    }

    /// To the next question, or all answered; `words` are this question's, when not the
    /// composer's (typed in a dialog where there is none).
    func goOn(writing words: String? = nil) {
        written[current.id] = words ?? typed()
        if isLast {
            submit()
        } else {
            step += 1
            write(written[current.id] ?? "")
        }
    }

    func back() {
        guard step > 0 else { return }
        written[current.id] = typed()
        step -= 1
        write(written[current.id] ?? "")
    }

    /// Each question's choices in the order offered, then what was written for it.
    private func submit() {
        var answers: [String: JSONValue] = [:]
        for question in questions {
            var picked = question.options.map(\.label).filter { chosen[question.id, default: []].contains($0) }
            if let text = written[question.id]?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty { picked.append(text) }
            answers[question.id] = .array(picked.map { .string($0) })
        }
        sent = true
        write("")
        answer(["answers": .object(answers)])
    }

    /// The answers did not get there: the last question again, as it was left.
    func returned() {
        sent = false
        write(written[current.id] ?? "")
    }
}
