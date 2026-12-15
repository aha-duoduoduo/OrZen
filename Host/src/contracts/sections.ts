// A conversation cut into sections of whole turns, so that the apps hold only the ones near the
// screen (docs/app-architecture.md, "长对话：按段存取").

/// About what rows show, for telling their height before they are fetched: counts an app turns into
/// points at its own width and text size. `units`: a line's width, two for a Chinese character.
export interface Shape {
  /// Messages the user typed.
  messages: number;
  messageLines: number;
  messageUnits: number;
  /// Text of answers: paragraphs, their lines as written, and how wide those are together.
  blocks: number;
  lines: number;
  units: number;
  /// Lines of code and rows of tables.
  code: number;
  rows: number;
  /// Rows of one small line: a turn's header, its actions, a step, a notice.
  small: number;
}

/// The part a section holds of a turn too long for one: what the turn's other rows need to know
/// of its steps without them.
export interface TurnPart {
  turnId: string;
  /// Where its work began, in the part that has it.
  started?: number;
  /// Steps and what was said between them, without the items the apps get whole whichever part
  /// they hold (`SectionContent.around`).
  steps: number;
  /// What its edits changed, as the agent reported them.
  paths: string[];
  added: number;
  removed: number;
  /// Where it last says something that can be the turn's answer.
  final?: number;
  /// Where the note stands that it ends on, after its last words: a turn that says nothing else has
  /// it for its answer.
  note?: number;
  /// It wrote back to the conversation that asked while it ran.
  replied?: true;
  /// What it shows with the turn's work open.
  opened: Shape;
}

export interface Section {
  /// Position of its first item; it goes up to the next one's.
  start: number;
  /// Sequence number of the last change in it.
  seq: number;
  items: number;
  turns: number;
  /// Subagents the agent started itself.
  agents: number;
  /// What ran its last turn that was not rewound, for the header of the one after it.
  agent: string | null;
  model: string | null;
  /// The same without the turns another conversation started, when those end it.
  own?: { agent: string | null; model: string | null };
  /// What it shows with every turn's work folded; `exchange` of it, the turns another conversation
  /// started, which a coordinator folds into a line.
  shape: Shape;
  exchange: Shape;
  /// Of turns longer than a section.
  parts: TurnPart[];
}

/// `keep`: how many of the sections the asker has, counted from the first, are still as they were;
/// the rest are `sections`.
export interface SectionOutline {
  /// Changes when the conversation is cut anew: nothing the asker has counts then.
  epoch: string;
  /// The sequence number it is as of.
  seq: number;
  keep: number;
  sections: Section[];
}
