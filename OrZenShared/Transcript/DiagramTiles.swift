#if os(macOS)
import AppKit
#else
import UIKit
#endif
import QuartzCore

/// A diagram in a row, as tiles (`DiagramMetrics.tiles`) in one layer: only those near the screen
/// hold a picture, each drawn once as fine as the screen and kept in `ImageStore`. A tile not drawn
/// in the appearance shown keeps the other appearance's until it is, so a switch leaves no gap;
/// one that was empty fades in. Both apps' diagram rows put `layer` where the picture goes.
@MainActor
final class DiagramTiles {
    let layer = CALayer()
    private var text = ""
    private var size = CGSize.zero
    /// A tile: where it is in the diagram, its layer, the picture it shows (nil for none, or the
    /// other appearance's while its own is drawn) and whether it is near the screen.
    private struct Tile {
        let rect: CGRect
        let layer: CALayer
        var key: String?
        var near = false
    }
    private var tiles: [Tile] = []
    private var dark = true

    /// Around what is on screen, what is kept ready, in points.
    private static let margin: CGFloat = 600

    /// The diagram `text` of `size` points, shown in `frame` of the host's layer; `seen` is the
    /// part of the host on screen.
    func show(_ text: String, size: CGSize, frame: CGRect, dark: Bool, scale: CGFloat, seen: CGRect) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if text != self.text || size != self.size {
            self.text = text
            self.size = size
            tiles.forEach { $0.layer.removeFromSuperlayer() }
            tiles = DiagramMetrics.tiles(size).map { rect in
                let tile = CALayer()
                tile.contentsGravity = .resize
                layer.addSublayer(tile)
                return Tile(rect: rect, layer: tile)
            }
        }
        layer.frame = frame
        // Edges on whole pixels: two tiles meeting inside one pixel each covered part of it, and a
        // darker line ran down the picture there.
        let factor = size.width > 0 ? frame.width / size.width : 0
        let pixel = { (points: CGFloat) in (points * factor * scale).rounded() / scale }
        for tile in tiles {
            let left = pixel(tile.rect.minX), top = pixel(tile.rect.minY)
            tile.layer.frame = CGRect(x: left, y: top, width: pixel(tile.rect.maxX) - left, height: pixel(tile.rect.maxY) - top)
            tile.layer.contentsScale = scale
        }
        CATransaction.commit()
        self.dark = dark
        refresh(seen.insetBy(dx: -Self.margin, dy: -Self.margin).offsetBy(dx: -frame.minX, dy: -frame.minY))
    }

    /// Off screen: no tile keeps its picture.
    func clear() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for index in tiles.indices {
            tiles[index].layer.contents = nil
            tiles[index].key = nil
            tiles[index].near = false
        }
        CATransaction.commit()
    }

    private func refresh(_ near: CGRect) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        for index in tiles.indices {
            tiles[index].near = tiles[index].layer.frame.intersects(near)
            guard tiles[index].near else {
                if tiles[index].layer.contents != nil {
                    tiles[index].layer.contents = nil
                    tiles[index].key = nil
                }
                continue
            }
            let key = Diagrams.tileKey(text, dark: dark, index: index)
            guard tiles[index].key != key else { continue }
            if let image = ImageStore.shared.image(key) {
                put(image, key, at: index, fade: false)
                continue
            }
            if tiles[index].layer.contents == nil, let other = ImageStore.shared.image(Diagrams.tileKey(text, dark: !dark, index: index)) {
                put(other, nil, at: index, fade: false)
            }
            let (text, dark) = (self.text, self.dark)
            ImageStore.shared.request(key, fetch: { try await Diagrams.tile(text, dark: dark, index: index) }) { [weak self] in
                guard let self, self.text == text, self.dark == dark, self.tiles.indices.contains(index), self.tiles[index].near,
                      self.tiles[index].key != key, let image = ImageStore.shared.image(key) else { return }
                self.put(image, key, at: index, fade: true)
            }
        }
    }

    private func put(_ image: PlatformImage, _ key: String?, at index: Int, fade: Bool) {
        CATransaction.begin()
        CATransaction.setDisableActions(!fade)
        CATransaction.setAnimationDuration(0.2)
        #if os(macOS)
        tiles[index].layer.contents = image.cgImage(forProposedRect: nil, context: nil, hints: nil)
        #else
        tiles[index].layer.contents = image.cgImage
        #endif
        tiles[index].key = key
        CATransaction.commit()
    }
}
