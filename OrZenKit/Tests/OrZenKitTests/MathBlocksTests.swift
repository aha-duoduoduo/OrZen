import Testing
@testable import OrZenKit

struct MathBlocksTests {
    @Test func parsesInlineAndDisplayDelimiters() throws {
        let matrix = "A_{1,2} = \\begin{pmatrix} a_1 & b_1 \\\\ a_2 & b_2 \\end{pmatrix}"
        let md = """
        行内美元 $x^2 + y_1 = z$ 与圆括号 \\(\\frac{a}{b}\\)，保留下划线。

        $$
        \\boxed{\\mathrm{Keep} = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}}
        $$

        \\[
        \\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}
        \\]

        $$
        \(matrix)
        $$
        """
        let blocks = MarkdownBlocks.parse(md)
        try #require(blocks.count == 4)
        guard case .paragraph(let runs) = blocks[0] else { Issue.record("expected paragraph"); return }
        let maths = runs.filter { $0.math != nil }
        #expect(maths.map(\.math) == ["x^2 + y_1 = z", "\\frac{a}{b}"])
        #expect(maths.map(\.text) == ["$x^2 + y_1 = z$", "\\(\\frac{a}{b}\\)"])

        guard case .math(let latex1, let raw1, let depth1) = blocks[1] else { Issue.record("expected display math 1"); return }
        #expect(latex1 == "\\boxed{\\mathrm{Keep} = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}}")
        #expect(raw1.hasPrefix("$$") && raw1.hasSuffix("$$"))
        #expect(depth1 == 0)

        guard case .math(let latex2, let raw2, let depth2) = blocks[2] else { Issue.record("expected display math 2"); return }
        #expect(latex2 == "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}")
        #expect(raw2.hasPrefix("\\[") && raw2.hasSuffix("\\]"))
        #expect(depth2 == 0)

        guard case .math(let latex, _, _) = blocks[3] else { Issue.record("expected matrix"); return }
        #expect(latex == matrix)
    }

    @Test func splitsDisplayMathWithoutBlankLinesAndInsideLists() {
        let md = """
        公式如下：
        $$E = mc^2$$
        其中 $c$ 是光速。

        1. 列表项：
           \\[\\int_0^1 x^2\\,dx = \\frac{1}{3}\\]
           继续说明。
        """
        let blocks = MarkdownBlocks.parse(md)
        #expect(blocks.count == 6)
        guard case .paragraph = blocks[0],
              case .math(let e, _, let d0) = blocks[1],
              case .paragraph = blocks[2],
              case .list = blocks[3],
              case .math(let integral, _, let d1) = blocks[4],
              case .list = blocks[5] else {
            Issue.record("unexpected block sequence: \(blocks)")
            return
        }
        #expect(e == "E = mc^2" && d0 == 0)
        #expect(integral == "\\int_0^1 x^2\\,dx = \\frac{1}{3}" && d1 == 1)
    }

    @Test func doesNotMisparseCurrencyOrPlainProse() {
        let samples = [
            "花了 $5 和 $10。",
            "花了 $5 美元和 $10 美元。",
            "花了$5和$10。",
            "花了 $5 和 10$。",
            "预算 US$50 到 US$100。",
            "I spent $5 and $10 today.",
            "Range is ($5, $10) or $5-$10.",
            "变量 $HOME 和 $PATH 不会变。",
            "路径在 $HOME/$USER 下。",
            "转义 \\$x^2\\$ 保持原样。"
        ]
        for sample in samples {
            let blocks = MarkdownBlocks.parse(sample)
            guard case .paragraph(let runs) = blocks.first else { Issue.record("expected paragraph for \(sample)"); continue }
            #expect(runs.allSatisfy { $0.math == nil }, "unexpected math in: \(sample) -> \(runs)")
        }
        // Currency followed by genuine inline math on the same line.
        let mixed = MarkdownBlocks.parse("花了 $5 和 $10美元，最后结果是$x = 15$。")
        guard case .paragraph(let runs) = mixed.first else { Issue.record("expected paragraph"); return }
        let maths = runs.compactMap(\.math)
        #expect(maths == ["x = 15"])
        // A price with a slash before a formula, and Chinese a formula sets as text.
        for (text, latex) in [("价格 $5/月，公式为$x+1$", ["x+1"]), ("速度 $\\text{速度} = v$", ["\\text{速度} = v"])] {
            guard case .paragraph(let runs) = MarkdownBlocks.parse(text).first else { Issue.record("expected paragraph"); continue }
            #expect(runs.compactMap(\.math) == latex, "\(text) -> \(runs)")
        }
    }

    /// A formula in an image's address or caption, or a link's address, shows as written there.
    @Test func formulasInAddressesAndCaptionsStayWritten() {
        #expect(MarkdownBlocks.parse("![面积 $x^2$](/tmp/$a+b$.png)") == [.media([MediaRef(source: "/tmp/$a+b$.png", alt: "面积 $x^2$", kind: .image)])])
        #expect(MarkdownBlocks.parse("见 ![面积 $x^2$](/tmp/$a+b$.png)") == [
            .paragraph([InlineRun("见")]),
            .media([MediaRef(source: "/tmp/$a+b$.png", alt: "面积 $x^2$", kind: .image)])
        ])
        guard case .paragraph(let runs) = MarkdownBlocks.parse("见 [说明](https://e.com/$a+b$)").first else { Issue.record("expected paragraph"); return }
        #expect(runs.compactMap(\.link) == ["https://e.com/$a+b$"])
        let doc = MarkdownDocument.parse("![面积 $x^2$](/tmp/$a+b$.png) [说明](https://e.com/$a+b$)")
        guard case .paragraph(let docRuns)? = doc.first?.block else { Issue.record("expected document paragraph"); return }
        #expect(docRuns.compactMap(\.image) == [InlineImage(source: "/tmp/$a+b$.png", alt: "面积 $x^2$")])
        #expect(docRuns.compactMap(\.link) == ["https://e.com/$a+b$"])
    }

    @Test func ignoresCodeBlocksAndInlineCode() {
        let md = """
        行内代码 `$x^2$` 和 `\\(y^2\\)` 不渲染。

        ```latex
        $$\\frac{1}{2}$$
        \\(a + b\\)
        ```

            $$x + y$$
        """
        let blocks = MarkdownBlocks.parse(md)
        #expect(blocks.count == 3)
        guard case .paragraph(let runs) = blocks[0] else { Issue.record("expected paragraph"); return }
        #expect(runs.allSatisfy { $0.math == nil })
        #expect(runs.filter(\.code).map(\.text) == ["$x^2$", "\\(y^2\\)"])
        guard case .code(let lang, let fenced, _) = blocks[1] else { Issue.record("expected fenced code"); return }
        #expect(lang == "latex")
        #expect(fenced.contains("$$\\frac{1}{2}$$"))
        guard case .code(nil, let indented, _) = blocks[2] else { Issue.record("expected indented code"); return }
        #expect(indented == "$$x + y$$")
    }

    @Test func leavesUnclosedStreamingDelimitersAsPlainText() {
        let streaming = [
            "正在推导 $x + \\frac{1}{2",
            "正在推导 \\(a + b",
            "正在推导\n$$\n\\sum_{i=1}^n",
            "正在推导\n\\[\n\\begin{pmatrix} 1 & 2"
        ]
        for text in streaming {
            let blocks = MarkdownBlocks.parse(text)
            for block in blocks {
                if case .math = block { Issue.record("unclosed delimiter parsed as math: \(text)") }
                if case .paragraph(let runs) = block {
                    #expect(runs.allSatisfy { $0.math == nil }, "unclosed inline math in: \(text)")
                }
            }
        }
    }
}
