import AppKit

/// How the cards move: on springs that start from wherever a card shows now, so a move asked for
/// half-way through another carries on from there instead of jumping. Moves are added on top of
/// the view's final place, so AppKit's own layout never fights them.
@MainActor
enum CardMotion {
    /// Settled in about four tenths of a second, without overshooting.
    static func spring(_ keyPath: String, settle: CFTimeInterval = 0.42) -> CASpringAnimation {
        let spring = CASpringAnimation(perceptualDuration: settle, bounce: 0)
        spring.keyPath = keyPath
        spring.duration = spring.settlingDuration
        return spring
    }

    /// Puts `view` at `frame`, moving there from where it shows now, or from `start`. A change of
    /// size grows or shrinks it there too, about the corner its position holds.
    static func move(_ view: NSView, to frame: CGRect, from start: CGRect? = nil, delay: CFTimeInterval = 0, settle: CFTimeInterval = 0.42) {
        guard let layer = view.layer else { return view.frame = frame }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let shown = layer.presentation() ?? layer
        var size = CGSize(width: shown.bounds.width * shown.transform.m11, height: shown.bounds.height * shown.transform.m22)
        if let start {
            view.frame = start
            size = start.size
        }
        let from = start == nil ? shown.position : layer.position
        view.frame = frame
        CATransaction.commit()
        slide(layer, by: CGPoint(x: from.x - layer.position.x, y: from.y - layer.position.y), delay: delay, settle: settle)
        guard frame.width > 0, frame.height > 0, abs(size.width - frame.width) > 0.5 || abs(size.height - frame.height) > 0.5 else { return }
        let zoom = spring("transform", settle: settle)
        zoom.fromValue = NSValue(caTransform3D: CATransform3DMakeScale(size.width / frame.width, size.height / frame.height, 1))
        zoom.toValue = NSValue(caTransform3D: CATransform3DIdentity)
        delayed(zoom, by: delay, on: layer)
        layer.add(zoom, forKey: "zoom")
    }

    /// Slides a layer from `offset` away back to where it is.
    static func slide(_ layer: CALayer, by offset: CGPoint, delay: CFTimeInterval = 0, settle: CFTimeInterval = 0.42) {
        guard offset != .zero else { return }
        let spring = spring("position", settle: settle)
        spring.isAdditive = true
        spring.fromValue = NSValue(point: offset)
        spring.toValue = NSValue(point: .zero)
        delayed(spring, by: delay, on: layer)
        layer.add(spring, forKey: nil)
    }

    /// Fades to `alpha` from what shows now, after `delay`, then calls `done` unless another fade
    /// came after. AppKit's own animation, which every view takes, layer of its own or not.
    static func fade(_ view: NSView, to alpha: CGFloat, duration: CFTimeInterval = 0.2, delay: CFTimeInterval = 0,
                     done: (@MainActor @Sendable () -> Void)? = nil) {
        let key = ObjectIdentifier(view)
        fades[key, default: 0] += 1
        let turn = fades[key]
        guard delay > 0 else { return animate(view, to: alpha, duration: duration, turn: turn, done: done) }
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak view] in
            MainActor.assumeIsolated {
                guard let view else { return }
                animate(view, to: alpha, duration: duration, turn: turn, done: done)
            }
        }
    }

    private static func animate(_ view: NSView, to alpha: CGFloat, duration: CFTimeInterval, turn: Int?,
                                done: (@MainActor @Sendable () -> Void)?) {
        let key = ObjectIdentifier(view)
        guard fades[key] == turn else { return }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = duration
            context.timingFunction = CAMediaTimingFunction(name: alpha > view.alphaValue ? .easeOut : .easeIn)
            view.animator().alphaValue = alpha
        } completionHandler: {
            MainActor.assumeIsolated {
                // Faded somewhere else since: the later fade decides.
                guard fades[key] == turn else { return }
                done?()
            }
        }
    }

    /// Shows the view at `alpha` at once; a fade on its way stops.
    static func set(_ view: NSView, alpha: CGFloat) {
        fades[ObjectIdentifier(view), default: 0] += 1
        view.alphaValue = alpha
    }

    /// The latest fade asked of each view, so an earlier one's end does nothing.
    private static var fades: [ObjectIdentifier: Int] = [:]

    /// Moves a view through `waypoint` to `frame`: out of the stack, slowing to a stop there, then
    /// into its place.
    static func swing(_ view: NSView, to frame: CGRect, through waypoint: CGRect, duration: CFTimeInterval = 0.5, turn: Double = 0.42) {
        guard let layer = view.layer else { return view.frame = frame }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let from = (layer.presentation() ?? layer).position
        view.frame = waypoint
        let middle = layer.position
        view.frame = frame
        CATransaction.commit()
        let to = layer.position
        let path = CAKeyframeAnimation(keyPath: "position")
        path.isAdditive = true
        path.values = [CGPoint(x: from.x - to.x, y: from.y - to.y), CGPoint(x: middle.x - to.x, y: middle.y - to.y), CGPoint.zero].map { NSValue(point: $0) }
        path.keyTimes = [0, NSNumber(value: turn), 1]
        path.timingFunctions = [CAMediaTimingFunction(controlPoints: 0.2, 0.7, 0.3, 1), CAMediaTimingFunction(controlPoints: 0.45, 0, 0.2, 1)]
        path.duration = duration
        layer.add(path, forKey: nil)
    }

    /// Grows the view into place from `scale` of its size, about its middle.
    static func grow(_ view: NSView, from scale: CGFloat, delay: CFTimeInterval = 0) {
        guard let layer = view.layer else { return }
        let spring = spring("transform")
        spring.fromValue = NSValue(caTransform3D: scaled(layer, scale))
        spring.toValue = NSValue(caTransform3D: CATransform3DIdentity)
        delayed(spring, by: delay, on: layer)
        layer.add(spring, forKey: "grow")
    }

    /// Shrinks the view to `scale` of its size about its middle, and keeps it there until it grows
    /// again or is restored.
    static func shrink(_ view: NSView, to scale: CGFloat, duration: CFTimeInterval = 0.22) {
        guard let layer = view.layer else { return }
        let shrink = CABasicAnimation(keyPath: "transform")
        shrink.fromValue = NSValue(caTransform3D: (layer.presentation() ?? layer).transform)
        shrink.toValue = NSValue(caTransform3D: scaled(layer, scale))
        shrink.duration = duration
        shrink.timingFunction = CAMediaTimingFunction(name: .easeIn)
        shrink.fillMode = .forwards
        shrink.isRemovedOnCompletion = false
        layer.add(shrink, forKey: "grow")
    }

    /// Its own size again at once: a card shrunk as the deck was put away is shown later anywhere in it.
    static func restore(_ view: NSView) { view.layer?.removeAnimation(forKey: "grow") }

    /// A scale about the layer's middle, wherever its anchor is.
    private static func scaled(_ layer: CALayer, _ scale: CGFloat) -> CATransform3D {
        let middle = CGPoint(x: layer.bounds.width * (0.5 - layer.anchorPoint.x), y: layer.bounds.height * (0.5 - layer.anchorPoint.y))
        var transform = CATransform3DMakeTranslation(-middle.x, -middle.y, 0)
        transform = CATransform3DConcat(transform, CATransform3DMakeScale(scale, scale, 1))
        return CATransform3DConcat(transform, CATransform3DMakeTranslation(middle.x, middle.y, 0))
    }

    private static func delayed(_ animation: CAAnimation, by delay: CFTimeInterval, on layer: CALayer) {
        guard delay > 0 else { return }
        animation.beginTime = layer.convertTime(CACurrentMediaTime(), from: nil) + delay
        animation.fillMode = .backwards
    }
}


