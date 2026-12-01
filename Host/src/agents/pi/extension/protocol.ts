// What the Host and the extensions it loads into Pi agree on. The extensions run inside Pi, so the
// Host takes these from here and nothing else of theirs.

export const PERMISSION_TITLE = 'orzen:permission';

/// The question extension's tool, Claude Code's by name and input, so the apps show its call as
/// the question it asks, and a switch between the two agents carries it over as it is.
export const QUESTION_TOOL = 'AskUserQuestion';

/// The input dialog it asks by: the questions go as its placeholder, and its value comes back as
/// `{ answers }` keyed by the question's words, or `{ message }` when the user wrote instead.
export const QUESTION_TITLE = 'orzen:question';

export const RELOAD_DESCRIPTION = '重新加载扩展、技能、提示模板、上下文文件和 MCP 服务';

/// The status the bash extension keeps its count of background commands under.
export const BACKGROUND_STATUS = 'orzen:background';

/// The custom message by which it tells the agent about them.
export const BACKGROUND_MESSAGE = 'orzen:background';

/// The field of a response whose usage was more than the model's window: what the provider reported.
export const IMPLAUSIBLE_USAGE = 'orzenImplausibleUsage';
