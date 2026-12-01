"""The outcome of a check from its full output, in a few lines: what passed and failed, and the
first lines of each failure or of the first errors. The check scripts call it on their logs.

    summarize.py tsc <log>          TypeScript's type check
    summarize.py build <log>        an Xcode build
    summarize.py xctest <log>       Xcode's tests (the iPhone's UI tests)
    summarize.py swift <log>        swift test (Swift Testing)
    summarize.py go <log>           go test -json
    summarize.py go-text <log>      go test -json's output as go test prints it, for the log

Each prints the outcome and exits 0, whatever it found: the script's own exit code says whether the
check passed.
"""
import json
import os
import re
import sys

SHOWN = 8
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
COMPILE = re.compile(r"^(/[^:]+):(\d+)(?::\d+)?: (error|warning): (.*)$")


def short(path):
    """A path as the repository names it."""
    return os.path.relpath(path, ROOT) if path.startswith(ROOT) else path


def cut(text, width=200):
    return text if len(text) <= width else text[: width - 1] + "…"


def compile_errors(lines):
    """A compiler's errors, each once, as file:line: message (Xcode reports some twice); errors that
    name no place, as a failed build step or "Build failed", only when none does."""
    seen, located, plain, warnings = set(), [], [], set()
    for line in lines:
        match = COMPILE.match(line)
        if match:
            path, number, kind, text = match.groups()
            entry = f"{short(path)}:{number}: {text}"
            if kind == "warning":
                if path.startswith(ROOT) and "/DerivedData" not in path:
                    warnings.add(entry)
                continue
            if entry not in seen:
                seen.add(entry)
                located.append(entry)
        elif re.match(r"^(xcodebuild: )?error: ", line) and line not in seen:
            seen.add(line)
            plain.append(line.removeprefix("xcodebuild: "))
    return located or plain, sorted(warnings)


def show(items, more="另有 {} 条，见日志"):
    for item in items[:SHOWN]:
        print(f"  {cut(item)}")
    if len(items) > SHOWN:
        print(more.format(len(items) - SHOWN))


def tail(lines, count=6):
    """The last lines that say something, when a failure names no error of its own."""
    return [cut(line) for line in lines if line.strip()][-count:]


def tsc(lines):
    errors = []
    for line in lines:
        if re.search(r": error TS\d+:", line):
            errors.append(line.strip())
        elif errors and line.startswith("  ") and len(errors[-1].split("\n")) < 3:
            errors[-1] += "\n" + line.rstrip()
    if not errors:
        print("类型检查：通过")
        return
    print(f"类型检查：{len(errors)} 个错误")
    for error in errors[:SHOWN]:
        first, *rest = error.split("\n")
        print(f"  {cut(first)}")
        for line in rest:
            print(f"    {cut(line.strip())}")
    if len(errors) > SHOWN:
        print(f"另有 {len(errors) - SHOWN} 个，见日志")


def build(lines):
    errors, warnings = compile_errors(lines)
    succeeded = any("** BUILD SUCCEEDED **" in line or "** ARCHIVE SUCCEEDED **" in line for line in lines)
    if succeeded and not errors:
        note = f"，本项目的警告 {len(warnings)} 条" if warnings else ""
        print(f"构建：成功{note}")
        return
    print(f"构建：失败，{len(errors)} 个错误" if errors else "构建：失败")
    show(errors) if errors else show(tail(lines))


def xctest(lines):
    errors, _ = compile_errors(line for line in lines if " error: -[" not in line)
    if any(re.search(r"\*\* (TEST )?BUILD FAILED \*\*", line) for line in lines) or (errors and not any("Test Case" in line for line in lines)):
        print(f"构建：失败，{len(errors)} 个错误")
        show(errors) if errors else show(tail(lines))
        return
    results, reasons = {}, {}
    for line in lines:
        match = re.match(r"^Test Case '-\[\S+ (\w+)\]' (passed|failed|skipped) \(([\d.]+) seconds\)", line)
        if match:
            results[match.group(1)] = (match.group(2), match.group(3))
            continue
        match = re.match(r"^(/[^:]+):(\d+): error: -\[\S+ (\w+)\] : (.*)$", line)
        if match:
            reasons.setdefault(match.group(3), []).append(f"{short(match.group(1))}:{match.group(2)}: {match.group(4)}")
    passed = [name for name, (state, _) in results.items() if state == "passed"]
    failed = [name for name, (state, _) in results.items() if state == "failed"]
    skipped = [name for name, (state, _) in results.items() if state == "skipped"]
    seconds = sum(float(time) for _, time in results.values())
    extra = f"，跳过 {len(skipped)}" if skipped else ""
    print(f"测试：通过 {len(passed)}，失败 {len(failed)}{extra}（{round(seconds)} 秒）")
    # A test that failed with no error of its own crashed or ran out of time: what xcodebuild said of it.
    ended = [line.strip() for line in lines if re.search(r"crashed|exited with|timed out|never began", line)]
    for name in failed:
        print(f"✗ {name}")
        show(reasons.get(name) or ended[:3])
    if not results:
        show(tail(lines))


def swift(lines):
    errors, _ = compile_errors(lines)
    run = next((line for line in reversed(lines) if re.search(r"Test run with \d+ tests?", line)), None)
    if run is None:
        print(f"构建：失败，{len(errors)} 个错误" if errors else "测试：没有运行完")
        show(errors) if errors else show(tail(lines))
        return
    total = int(re.search(r"Test run with (\d+) tests?", run).group(1))
    # Each issue, with the values its expectation saw (the ↳ lines under it) and, for a test run with
    # arguments, the argument it failed with.
    issues, last = {}, None
    for line in lines:
        match = re.search(r"Test (.+?) recorded an issue(?: with \d+ arguments? (.+?))? at (\S+?):(\d+):\d+: (.*)$", line)
        if match:
            name, argument, path, number, text = match.groups()
            last = issues.setdefault(name, [])
            last.append(f"{path}:{number}: {text}" + (f"（参数 {argument}）" if argument else ""))
        elif last is not None and line.startswith("↳ "):
            if not line.endswith("→ false"):
                last.append("  " + line[2:].strip())
        else:
            last = None
    failed = []
    for line in lines:
        match = re.search(r"Test (.+?)(?: with \d+ test cases?)? failed after", line)
        if match and not line.lstrip(" ✘􀢄").startswith("Test run") and match.group(1) not in failed:
            failed.append(match.group(1))
    seconds = re.search(r"after ([\d.]+) seconds", run)
    took = f"（{round(float(seconds.group(1)))} 秒）" if seconds else ""
    print(f"测试：通过 {total - len(failed)}，失败 {len(failed)}{took}")
    for name in failed[:SHOWN]:
        print(f"✗ {name}")
        show(issues.get(name, [])[:6])
    if len(failed) > SHOWN:
        print(f"另有 {len(failed) - SHOWN} 项失败，见日志")


def events(lines):
    """go test -json's events, and the lines that are not one (what go itself printed)."""
    for line in lines:
        try:
            event = json.loads(line)
        except ValueError:
            event = None
        yield (event, None) if isinstance(event, dict) else (None, line)


def go(lines):
    tests, output, built, packages = {}, {}, [], []
    for event, line in events(lines):
        if event is None:
            built.append(line)
            continue
        name, action = event.get("Test"), event.get("Action")
        if action == "build-output":
            built.append(event.get("Output", "").rstrip("\n"))
        elif name and action == "output":
            text = event.get("Output", "").rstrip("\n")
            if not re.match(r"^\s*(=== (RUN|PAUSE|CONT|NAME)|--- (FAIL|PASS|SKIP))", text):
                output.setdefault(name, []).append(text.strip())
        elif name and action in ("pass", "fail", "skip"):
            tests[name] = action
        elif not name and action in ("pass", "fail"):
            packages.append(event.get("Elapsed", 0))
    errors = [line for line in built if line.strip() and not line.startswith("#") and not line.startswith("FAIL")]
    if errors:
        print(f"构建：失败，{len(errors)} 行错误")
        show(errors)
    if not tests:
        return
    passed = [name for name, state in tests.items() if state == "pass"]
    failed = [name for name, state in tests.items() if state == "fail"]
    skipped = [name for name, state in tests.items() if state == "skip"]
    # A subtest's failure fails its parent too: the parent is counted and named only when nothing
    # under it failed.
    leaves = [name for name in failed if not any(other.startswith(name + "/") for other in failed)]
    extra = f"，跳过 {len(skipped)}" if skipped else ""
    print(f"测试：通过 {len(passed)}，失败 {len(leaves)}{extra}（{round(max(packages, default=0))} 秒）")
    for name in leaves[:SHOWN]:
        print(f"✗ {name}")
        show(output.get(name, [])[:4])
    if len(leaves) > SHOWN:
        print(f"另有 {len(leaves) - SHOWN} 项失败，见日志")


def go_text(lines):
    """What go test printed, from its events: the log a person reads."""
    for event, line in events(lines):
        text = line + "\n" if event is None else event.get("Output", "")
        sys.stdout.write(text)


def main():
    kind, path = sys.argv[1], sys.argv[2]
    with open(path, encoding="utf-8", errors="replace") as log:
        # Swift's build colours its messages even into a file.
        lines = re.sub(r"\x1b\[[0-9;]*m", "", log.read()).splitlines()
    {"tsc": tsc, "build": build, "xctest": xctest, "swift": swift, "go": go, "go-text": go_text}[kind](lines)


if __name__ == "__main__":
    main()
