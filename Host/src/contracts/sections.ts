export interface Shape {
  messages: number;
  messageLines: number;
  messageUnits: number;
  blocks: number;
  lines: number;
  units: number;
  code: number;
  rows: number;
  small: number;
}

export interface TurnPart {
  turnId: string;
  started?: number;
  steps: number;
  paths: string[];
  added: number;
  removed: number;
  final?: number;
  note?: number;
  replied?: true;
  opened: Shape;
}

export interface Section {
  start: number;
  seq: number;
  items: number;
  turns: number;
  agents: number;
  agent: string | null;
  model: string | null;
  own?: { agent: string | null; model: string | null };
  shape: Shape;
  exchange: Shape;
  parts: TurnPart[];
}

export interface SectionOutline {
  epoch: string;
  seq: number;
  keep: number;
  sections: Section[];
}
