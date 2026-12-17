import Testing
@testable import OrZenKit

struct MathBlocksTests {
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
        let mixed = MarkdownBlocks.parse("花了 $5 和 $10美元，最后结果是$x = 15$。")
        guard case .paragraph(let runs) = mixed.first else { Issue.record("expected paragraph"); return }
        let maths = runs.compactMap(\.math)
        #expect(maths == ["x = 15"])
        for (text, latex) in [("价格 $5/月，公式为$x+1$", ["x+1"]), ("速度 $\\text{速度} = v$", ["\\text{速度} = v"])] {
            guard case .paragraph(let runs) = MarkdownBlocks.parse(text).first else { Issue.record("expected paragraph"); continue }
            #expect(runs.compactMap(\.math) == latex, "\(text) -> \(runs)")
        }
    }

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
