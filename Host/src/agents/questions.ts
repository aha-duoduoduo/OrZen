import type { Question } from '../contracts/records.ts';

/// The questions of Claude Code's AskUserQuestion, whose input Pi's question tool takes too, as the
/// Host asks them: numbered in order.
export function askedQuestions(input: Record<string, unknown>): Question[] {
  const list = Array.isArray(input.questions) ? input.questions as Record<string, unknown>[] : [];
  return list.map((question, index) => ({
    id: `q${index + 1}`,
    header: String(question.header ?? ''),
    question: String(question.question ?? ''),
    options: (Array.isArray(question.options) ? question.options as Record<string, unknown>[] : []).map(option => ({
      label: String(option.label ?? ''),
      description: String(option.description ?? '')
    })),
    multiSelect: Boolean(question.multiSelect)
  }));
}

/// The answers as AskUserQuestion takes them: keyed by the question's words, the choices joined.
export function answersByQuestion(questions: Question[], answers: Record<string, string[]>): Record<string, string> {
  return Object.fromEntries(questions.map(question => [question.question, (answers[question.id] ?? []).join(', ')]));
}
