import Testing
@testable import OrZenKit

/// Answers and documents read as blocks: paragraphs, lists, code, tables, and the pictures and
/// media they show.
struct MarkdownTests {
    /// What an answer shows on its own, by an image or only by naming it.
    @Test func mediaOnItsOwnBecomesBlocks() {
        func refs(_ text: String) -> [[String]] {
            MarkdownBlocks.parse(text).map { block in
                guard case .media(let refs) = block else { return ["text"] }
                return refs.map { "\($0.kind.rawValue) \($0.source) \($0.alt)".trimmingCharacters(in: .whitespaces) }
            }
        }
        #expect(refs("![演示](demo.mp4)") == [["video demo.mp4 演示"]])
        #expect(refs("![a](a.png)\n![b](b.png)\n\n![c](c.png)") == [["image a.png a", "image b.png b", "image c.png c"]])
        #expect(refs("![视频](a.mov)\n\n![图](a.png)") == [["video a.mov 视频"], ["image a.png 图"]])
        #expect(refs("`/tmp/a.mp3`") == [["audio /tmp/a.mp3"]])
        #expect(refs("/tmp/a.pdf") == [["pdf /tmp/a.pdf"]])
        #expect(refs("[录屏](out/a.mp4)") == [["video out/a.mp4 录屏"]])
        #expect(refs("- `a.png`\n- `b.png`") == [["image a.png", "image b.png"]])
        #expect(refs("截图：/tmp/a.png") == [["image /tmp/a.png 截图"]])
        #expect(refs("截图：`a.png`") == [["image a.png 截图"]])
        #expect(refs("![报告](report.docx)") == [["file report.docx 报告"]])
        #expect(refs("![](https://x.test/pic?id=3)") == [["image https://x.test/pic?id=3"]])
        // Naming a file in a sentence, or a kind that is not shown by its name, stays text.
        #expect(refs("改了 `a.png` 这个文件") == [["text"]])
        #expect(refs("README.md") == [["text"]])
        #expect(refs("[说明](page.html)") == [["text"]])
        #expect(refs("- [瑞鹤图](<https://commons.wikimedia.org/wiki/File:Auspicious_Cranes.jpg>)") == [["text"]])
        #expect(refs("- `a.png`\n- 说明") == [["text"]])
        #expect(refs("```\n![a](a.png)\n```") == [["text"]])
    }

    /// A picture among words still shows: agents often write its caption on the very next line,
    /// which Markdown takes as one paragraph.
    @Test func picturesAmongWordsComeOut() {
        func shape(_ text: String) -> [String] {
            MarkdownBlocks.parse(text).map { block in
                switch block {
                case .media(let refs): return "media " + refs.map(\.source).joined(separator: " ")
                case .paragraph(let runs): return "text " + runs.map(\.text).joined()
                case .list(let entries): return "list " + entries.flatMap(\.paragraphs).map { $0.map(\.text).joined() }.joined(separator: "|")
                default: return "other"
                }
            }
        }
        #expect(shape("![图](a.png)\n**方案 A** — 说明") == ["media a.png", "text 方案 A — 说明"])
        #expect(shape("**方案 A**\n![图](a.png)") == ["text 方案 A", "media a.png"])
        #expect(shape("![1](1.png)\n说明一\n\n![2](2.png)\n说明二") == ["media 1.png", "text 说明一", "media 2.png", "text 说明二"])
        #expect(shape("看这张 ![图](a.png) 怎么样") == ["text 看这张", "media a.png", "text 怎么样"])
        #expect(shape("- 方案 A\n  ![图](a.png)\n- 方案 B") == ["list 方案 A", "media a.png", "list 方案 B"])
        // Not in code, and only an image counts: a sentence naming a file stays as it is.
        #expect(shape("改了 `a.png` 这个文件") == ["text 改了 a.png 这个文件"])
    }

    /// A README: what it writes in HTML means what it says, around and inside Markdown.
    @Test func aReadmeReadsAsItMeans() {
        let blocks = MarkdownDocument.parse("""
        <div align="center">

        # 快速 开始

        <p>
          <img alt="macOS" src="a.svg">
          <a href="https://b"><img src="b.png" width="100"></a>
        </p>

        </div>

        <!-- 注释 -->
        <script>不是文字</script>

        `<b>` and <kbd>K</kbd><br>![图](docs/b.png) ![演示](docs/c.mp4)

        <table align="center"><tr><th>a</th><th align="right">b</th></tr><tr><td>1 &amp; 2</td><td><img src="c.png"></td></tr></table>

        <details><summary>更多</summary>

        - 一项

        </details>
        """)
        func shape(_ block: DocumentBlock) -> String {
            func line(_ runs: [InlineRun]) -> String {
                runs.map { run in
                    if let image = run.image { return "[\(image.source)\(image.width.map { " \(Int($0))" } ?? "")\(run.link.map { " -> \($0)" } ?? "")]" }
                    return run.code ? "`\(run.text)`" : run.bold ? "*\(run.text)*" : run.link.map { "\(run.text)->\($0)" } ?? run.text
                }.joined()
            }
            let side = block.alignment == .center ? "center " : ""
            switch block.block {
            case .heading(let level, let runs): return "\(side)h\(level) \(line(runs))"
            case .paragraph(let runs): return "\(side)\(line(runs))"
            case .list(let entries): return "list \(entries.map { line($0.paragraphs[0]) })"
            case .table(let alignments, let header, let rows, _):
                return "table \(alignments) \(header.map(line)) \(rows.map { $0.map(line) })"
            default: return "\(block.block)"
            }
        }
        #expect(blocks.map(shape) == [
            "center h1 快速 开始",
            "center [a.svg] [b.png 100 -> https://b]",
            "`<b>` and `K`\n[docs/b.png] 演示->docs/c.mp4",
            "table [OrZenKit.TableAlignment.leading, OrZenKit.TableAlignment.trailing] [\"a\", \"b\"] [[\"1 & 2\", \"[c.png]\"]]",
            "*更多*",
            "list [\"一项\"]",
        ])
        #expect(MarkdownDocument.slug("快速 开始!") == "快速-开始")
        // An answer is not a document: the tag shows, and the picture comes out on its own.
        #expect(MarkdownBlocks.parse("文字 <b>x</b> ![图](a.png)") == [.paragraph([InlineRun("文字 <b>x</b>")]), .media([MediaRef(source: "a.png", alt: "图", kind: .image)])])
    }

    /// The edges a reader trips on: a character written as `&amp;#65;` read once, an inner tag's
    /// closing that leaves the outer centering, a code block closed only by its own fence, struck
    /// code, and a number too big to be whole.
    @Test func edgesReadAsWritten() {
        #expect(MarkdownDocument.decoded("&amp;#65; &#65; &lt;b&gt; &amp;amp;") == "&#65; A <b> &amp;")
        let centered = MarkdownDocument.parse("<div align=\"center\"><div>一</div>二</div>")
        #expect(centered.map(\.alignment) == [.center, .center])
        let fenced = "````\n```\n**原因：**里\n````\n**原因：**外"
        #expect(MarkdownBlocks.closingEmphasis(fenced) == "````\n```\n**原因：**里\n````\n**原因**：外")
        let multiTick = "`` **原因：**里 `` **原因：**外"
        #expect(MarkdownBlocks.closingEmphasis(multiTick) == "`` **原因：**里 `` **原因**：外")
        guard case .paragraph(let struck) = MarkdownBlocks.parse("~~`a`~~").first else { Issue.record("no paragraph"); return }
        #expect(struck.first?.code == true && struck.first?.strike == true)
        #expect(JSONValue.number(1e300).int == nil && JSONValue.number(3.9).int == 3)
    }

    /// `<br>` is how a model breaks a line inside a table's cell; it showed as the tag. Other tags,
    /// and one inside code, still show as written.
    @Test func lineBreakTags() {
        let blocks = MarkdownBlocks.parse("""
        | 模式 | 说明 |
        | --- | --- |
        | **文件预览**<br>`Sandbox` | 第一行<br/> 第二行<BR />`<br>` 和 <kbd>K</kbd><br> |

        上一句。<br>
        下一句<br>

        <br>

        **标题**<br>`code`
        """)
        guard case .table(_, _, let rows, _) = blocks.first else { Issue.record("no table"); return }
        #expect(rows == [[
            [InlineRun("文件预览", bold: true), InlineRun("\n"), InlineRun("Sandbox", code: true)],
            [InlineRun("第一行\n第二行\n"), InlineRun("<br>", code: true), InlineRun(" 和 <kbd>K</kbd>")],
        ]])
        #expect(Array(blocks.dropFirst()) == [
            .paragraph([InlineRun("上一句。\n下一句")]),
            .paragraph([InlineRun("标题", bold: true), InlineRun("\n"), InlineRun("code", code: true)]),
        ])
    }

    @Test func markdownBlocks() {
        let blocks = MarkdownBlocks.parse("段落 **粗** `code`\n\n```ts\nconst a = 1\n```\n\n| a | b |\n|---|--:|\n| 1 | 2 |\n\n1. 一\n2. 二")
        #expect(blocks.count == 4)
        #expect(blocks[1] == .code(language: "ts", text: "const a = 1"))
        guard case .table(let alignments, let header, let rows, _) = blocks[2] else { Issue.record("no table"); return }
        #expect(alignments == [.leading, .trailing] && header.count == 2 && rows.count == 1)
        guard case .list(let entries) = blocks[3] else { Issue.record("no list"); return }
        #expect(entries.map(\.marker) == ["1.", "2."])
    }

    /// A list item's later paragraphs stay in the item, and an image on its own becomes a block.
    @Test func listParagraphsAndImages() {
        let blocks = MarkdownBlocks.parse("- 第一段\n\n  第二段\n- 下一项\n\n![图](outputs/a.png)\n\n文字 ![图](b.png)")
        guard case .list(let entries) = blocks[0] else { Issue.record("no list"); return }
        #expect(entries.count == 2)
        #expect(entries[0].paragraphs.map { $0.map(\.text).joined() } == ["第一段", "第二段"])
        #expect(blocks[1] == .media([MediaRef(source: "outputs/a.png", alt: "图", kind: .image)]))
        guard case .paragraph = blocks[2] else { Issue.record("no text around the image"); return }
    }

    /// A code block or table an item holds is a block of its own, set in to the item's text; the
    /// list goes on after it, the item's later text without a marker, the numbers unchanged.
    @Test func listsBreakAroundTheBlocksTheirItemsHold() {
        let text = "1. 结构：\n\n   ```\n   A --> B\n   B --> C\n   ```\n\n   说明。\n2. 对象：\n\n   | 对象 | 职责 |\n   |---|---|\n   | Space | 范围 |\n3. 最后"
        let blocks = MarkdownBlocks.parse(text)
        #expect(blocks.count == 5)
        guard case .list(let first) = blocks[0], case .list(let rest) = blocks[2], case .list(let last) = blocks[4] else { Issue.record("lists not kept"); return }
        #expect(first.map(\.marker) == ["1."])
        #expect(blocks[1] == .code(language: nil, text: "A --> B\nB --> C", depth: 1))
        #expect(rest.map(\.marker) == ["", "2."])
        #expect(rest[0].paragraphs.map { $0.map(\.text).joined() } == ["说明。"])
        guard case .table(_, let header, let rows, let depth) = blocks[3] else { Issue.record("no table"); return }
        #expect(header.count == 2 && rows.count == 1 && depth == 1)
        #expect(last.map(\.marker) == ["3."])
    }

    /// An answer still being written, shown up to any character: no row that showed goes again, as
    /// when a heading's sign or a table's first line showed as text until the rest came (2026-12-14).
    @Test func streamedRowsStay() {
        let answer = "先看数字。\n\n## 数字\n\n- 甲\n- 乙\n\n1. 丙\n2. 丁\n\n> 引用\n\n| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n\n```js\nlet a = 1\n```\n\n---\n\n完"
        var shown = 0
        for end in answer.indices {
            let blocks = MarkdownBlocks.parse(String(StreamedMarks.whole(answer[..<end])))
            #expect(blocks.count >= shown, "\(answer[..<end].suffix(12))")
            for block in blocks {
                if case .paragraph(let runs) = block { #expect(!runs.map(\.text).joined().contains("|")) }
            }
            shown = blocks.count
        }
    }
}
