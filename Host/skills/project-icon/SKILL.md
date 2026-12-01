---
name: project-icon
description: Make the icon OrZen shows for a project, and set it with OrZen's set_project_icon tool. Use when the user asks for a project's icon or logo in OrZen to be made, replaced or improved.
---

# Project icon

OrZen shows each project with its own mark in the sidebar: 14 points, one
color, drawn from the shape alone. This skill makes that mark for the project the conversation
is in, with the user choosing, and sets it. Reply in the language of the user's message.

## 1. See what the project has

Read the README to learn what the project is. Look for pictures that may already be its icon:
`.orzen/icon.svg` (the one OrZen shows, when there is one), logos and app icons (`logo.svg`,
`brand/`, `*.xcassets/AppIcon.appiconset`, `*.icon`, `*.icns`, `favicon.ico`, and the like).

If it has one and the user has not said what they want, ask, and end your turn:

- **Replace**: a new icon takes the place of the one shown now. Look at the old one to know what
  is there, not to copy it.
- **Refine**: keep its idea and redraw it as clean vector shapes that hold up small.
- **Generate only**: icons as files for the user; what OrZen shows stays.

With nothing to go on, make a new one without asking.

## 2. Use the logo-design skill

Look for `logo-design/SKILL.md` in the skill folders: `~/.claude/skills`, `~/.agents/skills`,
`~/.pi/agent/skills`, `~/.codex/skills`. If it is in none, install it where the agent you are
keeps its skills (Claude Code: `~/.claude/skills`; Codex and Pi: `~/.agents/skills`):

```bash
git clone --depth 1 https://github.com/kaankiziltug/logo-design-skill /tmp/logo-design-skill
cp -R /tmp/logo-design-skill/skills/logo-design <skill folder>/logo-design
rm -rf /tmp/logo-design-skill
```

Read its SKILL.md and follow it on its fast track, with its scripts: no questions you can answer
from the project, three concepts, stop at its concept checkpoint. Do not build its logo kit or
presentation unless the user asks.

## 3. What OrZen can draw

Each concept is an SVG with a square viewBox, a transparent background and no plate behind the
mark, filled with `currentColor`, made only of `path`, `rect`, `circle`, `ellipse`, `line`,
`polygon`, `polyline` and `g`. Openings are real holes (`fill-rule="evenodd"`), not white shapes.
No text (outline any letters), images, gradients, clip paths, masks, filters, `<use>` or style
sheets. The mark fills most of the viewBox and still reads at 14 points.

## 4. Show the concepts, and wait

Put your work in the project's `.orzen/icon-drafts/`, nowhere else in it. Render each concept to
PNG and show the PNGs in your reply as Markdown images with full paths (not every view shows SVG),
one line on each and your recommendation. Then end your turn and wait for the user to choose.

## 5. Set the chosen one

Call `set_project_icon` with the chosen SVG. It is the only way to set the icon: an OrZen app
draws it first, as it draws icons, then it is kept at `.orzen/icon.svg`, where OrZen looks first,
and every device shows it at once. When OrZen cannot show it, nothing is set and you are told why:
tell the user, and ask whether to change it before trying again. When it is set, look at the
drawing it points to, which is how it shows. For generate only, do not call it; tell the user
where the files are.

Do not change the project's own logo or app icon files unless the user asks. Without the
`set_project_icon` tool you are not running in OrZen: say so, and leave the files in the drafts.
