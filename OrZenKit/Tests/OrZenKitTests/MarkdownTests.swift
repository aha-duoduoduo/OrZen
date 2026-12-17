import Testing
@testable import OrZenKit

struct MarkdownTests {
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

    /// A Mermaid block is drawn once its fence closes; while an answer is still writing it, it is
    /// code, or a half-written diagram would be drawn, fail and flash.
    @Test func diagramOnceClosed() {
        let whole = "前\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\n- 项\n\n  ```Mermaid\n  pie\n  ```\n"
        #expect(MarkdownBlocks.parse(whole).filter { if case .diagram = $0 { true } else { false } }.count == 2)
        let writing = "```mermaid\nflowchart LR\n```\n\n```mermaid\nflowchart LR\n  A --> B"
        let blocks = MarkdownBlocks.parse(writing)
        guard case .diagram? = blocks.first, case .code("mermaid", _, _)? = blocks.last else { Issue.record("\(blocks)"); return }
        #expect(DiagramBlocks.endsInOpenFence("````\n```\n````") == false)
    }
}
