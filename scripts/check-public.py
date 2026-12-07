#!/usr/bin/env python3
"""Checks a tree that is about to be published for what must not go out: personal names, addresses
and paths, e-mail addresses, keys and tokens, names given with --names, and links to files the tree
does not hold. Prints each finding as path:line: what, and exits 1 when there is any; 0 when the tree
is clean.

  scripts/check-public.py <folder> [--patterns FILE] [--names FILE]…

The personal patterns (machine names, domains, numbers: one regular expression a line, # for
comments) are not in the repository, as they are what it must not hold: by default
~/.config/orzen/personal-patterns.txt. Without the file the check still runs the general rules and
says the file is missing. --names files hold more such expressions, in the same form, for names that
must not appear in the text or the paths.
"""
import argparse
import ipaddress
import os
import re
import sys
import urllib.parse

# A Markdown link or image to a file, and a file of docs/ named in any text: each has to be in the tree.
MARKDOWN_LINK = re.compile(r"!?\[[^\]]*\]\(<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\)")
DOCS_PATH = re.compile(r"(?<![\w/.-])docs/[\w./-]+\.md\b")
SKIPPED_FOLDERS = {".git", "node_modules", "DerivedData.noindex", ".build", "参考"}
# A worktree's .git is a file naming where its repository is.
SKIPPED_FILES = {".git", ".DS_Store"}
DEFAULT_PATTERNS = os.environ.get("ORZEN_PERSONAL_PATTERNS") or os.path.expanduser("~/.config/orzen/personal-patterns.txt")

# Home folders that stand for anyone in examples and tests.
EXAMPLE_USERS = {"me", "you", "user", "name", "Shared", "runner", "orzen"}
EXAMPLE_MAIL = re.compile(r"@(example\.(com|org|net)|users\.noreply\.github\.com)$|^noreply@github\.com$", re.I)
MAIL = re.compile(r"(?<![\w.+-])[\w.+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![\w.-])")
# What looks like an address but is a file (icon@2x.png) or a one-letter example (a@b.com).
NOT_MAIL = re.compile(r"\.(png|jpe?g|gif|svg|pdf|webp|heic|swift|ts|js|json|md|txt)$|@[a-z]\.com$", re.I)
HOME = re.compile(r"(?:/Users/|/home/)([A-Za-z0-9._-]{2,})")
IPV4 = re.compile(r"(?<![\w.])(\d{1,3}(?:\.\d{1,3}){3})(?![\w.])")
SECRETS = [
    ("私钥", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("Anthropic 密钥", re.compile(r"sk-ant-[A-Za-z0-9_-]{16,}")),
    ("OpenAI 类密钥", re.compile(r"\bsk-[A-Za-z0-9]{32,}")),
    ("GitHub 令牌", re.compile(r"\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}")),
    ("AWS 密钥", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("Slack 令牌", re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}")),
    ("Google 密钥", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b")),
    ("Cloudflare 子域名", re.compile(r"\b[\w-]+\.\d{6,}\.workers\.dev\b")),
]


def public_ip(text):
    try:
        address = ipaddress.ip_address(text)
    except ValueError:
        return False
    # 100.64/10 is the carriers' shared space, which Tailscale takes for its own: not reachable from outside.
    documentation = [ipaddress.ip_network(n) for n in ("192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24", "100.64.0.0/10")]
    if address.is_private or address.is_loopback or address.is_unspecified or address.is_link_local or address.is_multicast:
        return False
    if any(address in network for network in documentation) or str(address) == "1.2.3.4":
        return False
    return True


def load_patterns(path, missing_is_fine=True):
    if not os.path.exists(path):
        if not missing_is_fine:
            raise SystemExit(f"没有规则文件 {path}")
        print(f"提示：没有个人信息的规则文件 {path}，只按通用规则检查", file=sys.stderr)
        return []
    patterns = []
    with open(path, encoding="utf-8") as file:
        for line in file:
            line = line.strip()
            if line and not line.startswith("#"):
                patterns.append(re.compile(line))
    return patterns


def missing_target(root, folder, target):
    """The file a link names when the tree has not got it; None for a web address or an anchor."""
    if re.match(r"^[a-z][a-z0-9+.-]*:", target, re.I) or target.startswith("#"):
        return None
    path = urllib.parse.unquote(target.split("#")[0].split("?")[0])
    if not path:
        return None
    full = os.path.normpath(os.path.join(root if path.startswith("/") else folder, path.lstrip("/")))
    return None if full.startswith(root + os.sep) and os.path.exists(full) else path


def findings_in(text, personal, names, root, folder, markdown):
    for number, line in enumerate(text.splitlines(), 1):
        for pattern in personal:
            match = pattern.search(line)
            if match:
                yield number, f"个人信息“{match.group(0)}”"
        for pattern in names:
            match = pattern.search(line)
            if match:
                yield number, f"不能出现的名字“{match.group(0)}”"
        for match in DOCS_PATH.finditer(line):
            if not os.path.exists(os.path.join(root, match.group(0))):
                yield number, f"提到导出里没有的文档 {match.group(0)}"
        for match in MARKDOWN_LINK.finditer(line) if markdown else ():
            target = missing_target(root, folder, match.group(1))
            if target:
                yield number, f"链接到导出里没有的文件 {target}"
        for kind, pattern in SECRETS:
            if pattern.search(line):
                yield number, kind
        for match in MAIL.finditer(line):
            if not EXAMPLE_MAIL.search(match.group(0)) and not NOT_MAIL.search(match.group(0)) and not match.group(0).startswith("git@"):
                yield number, f"邮箱 {match.group(0)}"
        for match in HOME.finditer(line):
            if match.group(1) not in EXAMPLE_USERS:
                yield number, f"用户目录 {match.group(0)}"
        for match in IPV4.finditer(line):
            if public_ip(match.group(1)):
                yield number, f"公网地址 {match.group(1)}"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("folder")
    parser.add_argument("--patterns", default=DEFAULT_PATTERNS)
    parser.add_argument("--names", action="append", default=[])
    options = parser.parse_args()
    personal = load_patterns(options.patterns)
    names = [pattern for path in options.names for pattern in load_patterns(path, missing_is_fine=False)]
    root = os.path.abspath(options.folder)
    found = 0
    for folder, folders, files in os.walk(root):
        folders[:] = sorted(name for name in folders if name not in SKIPPED_FOLDERS)
        for name in sorted(files):
            if name in SKIPPED_FILES:
                continue
            path = os.path.join(folder, name)
            relative = os.path.relpath(path, root)
            for pattern in personal + names:
                if pattern.search(relative):
                    print(f"{relative}: 文件名里有不能公开的内容")
                    found += 1
            try:
                with open(path, "rb") as file:
                    data = file.read()
            except OSError:
                continue
            if b"\0" in data[:8192]:
                continue
            for number, what in findings_in(data.decode("utf-8", "replace"), personal, names, root, folder, name.endswith(".md")):
                print(f"{relative}:{number}: {what}")
                found += 1
    if found:
        print(f"共 {found} 处，不能发布", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
