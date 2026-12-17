import QuartzCore

enum Glyph: Hashable {
    /// A conversation's states (`SidebarModel.glyph`), shown as its dot (`StateDot`). The turn's
    /// line in the transcript draws running, needs, failed and paused as marks of their own.
    case running, needs, unread, done, failed, failedUnread, inactive, paused
    case awaiting
    case dot, check, file, working
    case laptop
    /// A step's kind, the system's symbol by name (`StepSymbols`): quiet, lit while it runs, red
    /// when it failed.
    case symbol(String, SymbolTone)
}

enum SymbolTone: Hashable { case quiet, live, failed }

enum GlyphDrawing {
    static func draw(_ glyph: Glyph, in context: CGContext, size: CGFloat, color: PlatformColor? = nil) {
        context.saveGState()
        context.scaleBy(x: size / 16, y: size / 16)
        context.setLineCap(.round)
        context.setLineJoin(.round)
        switch glyph {
        case .running, .working:
            context.setStrokeColor((glyph == .running ? Theme.t1 : Theme.t2).cgColor)
            context.setLineWidth(1.6)
            context.addArc(center: CGPoint(x: 8, y: 8), radius: 6, startAngle: -.pi / 4, endAngle: -.pi / 4 + 29 / 6, clockwise: false)
            context.strokePath()
        case .needs:
            context.setStrokeColor(Theme.warm.cgColor)
            context.setLineWidth(1.6)
            context.strokeEllipse(in: CGRect(x: 2, y: 2, width: 12, height: 12))
            context.setFillColor(Theme.warm.cgColor)
            context.fillEllipse(in: CGRect(x: 8 - 2.6, y: 8 - 2.6, width: 5.2, height: 5.2))
        case .check:
            context.setStrokeColor(Theme.t2.cgColor)
            context.setLineWidth(1.6)
            context.addLines(between: [CGPoint(x: 4.2, y: 8.4), CGPoint(x: 6.7, y: 10.9), CGPoint(x: 11.8, y: 5.4)])
            context.strokePath()
        case .failed:
            context.setStrokeColor(Theme.fail.cgColor)
            context.setLineWidth(1.6)
            context.strokeEllipse(in: CGRect(x: 2, y: 2, width: 12, height: 12))
            context.addLines(between: [CGPoint(x: 6.2, y: 6.2), CGPoint(x: 9.8, y: 9.8)])
            context.addLines(between: [CGPoint(x: 9.8, y: 6.2), CGPoint(x: 6.2, y: 9.8)])
            context.strokePath()
        case .paused:
            context.setStrokeColor(Theme.t2.cgColor)
            context.setLineWidth(1.6)
            context.addLines(between: [CGPoint(x: 6, y: 4.8), CGPoint(x: 6, y: 11.2)])
            context.addLines(between: [CGPoint(x: 10, y: 4.8), CGPoint(x: 10, y: 11.2)])
            context.strokePath()
        case .unread, .failedUnread, .done, .inactive, .awaiting:
            break
        case .laptop:
            context.setStrokeColor((color ?? Theme.t3).cgColor)
            context.setLineWidth(1.3)
            context.addPath(CGPath(roundedRect: CGRect(x: 2.6, y: 3.2, width: 10.8, height: 7.8), cornerWidth: 1.3, cornerHeight: 1.3, transform: nil))
            context.strokePath()
            context.addLines(between: [CGPoint(x: 0.9, y: 13.1), CGPoint(x: 15.1, y: 13.1)])
            context.strokePath()
        case .symbol:
            break
        case .dot:
            context.setFillColor(Theme.t3.cgColor)
            context.fillEllipse(in: CGRect(x: 6.6, y: 6.6, width: 2.8, height: 2.8))
        case .file:
            context.setStrokeColor(Theme.t3.cgColor)
            context.setLineWidth(1.2)
            let path = CGMutablePath()
            path.move(to: CGPoint(x: 9.3, y: 2.3))
            path.addLine(to: CGPoint(x: 4.7, y: 2.3))
            path.addQuadCurve(to: CGPoint(x: 3.3, y: 3.7), control: CGPoint(x: 3.3, y: 2.3))
            path.addLine(to: CGPoint(x: 3.3, y: 12.3))
            path.addQuadCurve(to: CGPoint(x: 4.7, y: 13.7), control: CGPoint(x: 3.3, y: 13.7))
            path.addLine(to: CGPoint(x: 11.3, y: 13.7))
            path.addQuadCurve(to: CGPoint(x: 12.7, y: 12.3), control: CGPoint(x: 12.7, y: 13.7))
            path.addLine(to: CGPoint(x: 12.7, y: 5.7))
            path.closeSubpath()
            path.move(to: CGPoint(x: 9.3, y: 2.3))
            path.addLine(to: CGPoint(x: 9.3, y: 5.7))
            path.addLine(to: CGPoint(x: 12.7, y: 5.7))
            context.addPath(path)
            context.strokePath()
        }
        context.restoreGState()
    }
}

extension CALayer {
    func addTurn(period: CFTimeInterval, forKey key: String, beginTime: CFTimeInterval = 0) {
        let turn = CABasicAnimation(keyPath: "transform.rotation.z")
        turn.fromValue = 0
        turn.toValue = 2 * Double.pi
        turn.duration = period
        turn.repeatCount = .infinity
        turn.beginTime = beginTime
        // Otherwise the app leaving the screen takes it off, and it stands still on return.
        turn.isRemovedOnCompletion = false
        CATransaction.begin()
        CATransaction.setAnimationTimingFunction(CAMediaTimingFunction(name: .linear))
        add(turn, forKey: key)
        CATransaction.commit()
    }
}
