import CoreGraphics

/// Words in dots, five by seven per letter, as an old display writes them: the reasoning effort
/// beside the model and on its bar. Capitals and digits; anything else is a gap.
enum DotMatrix {
    /// The width `text` takes, with `pitch` from one dot's center to the next.
    static func width(_ text: String, pitch: CGFloat) -> CGFloat {
        let count = CGFloat(text.count)
        return count == 0 ? 0 : (count * 6 - 1) * pitch
    }

    static func height(pitch: CGFloat) -> CGFloat { 7 * pitch }

    /// Draws `text` with its top left at `origin` in a view whose origin is its top left.
    static func draw(_ text: String, at origin: CGPoint, pitch: CGFloat, color: PlatformColor) {
        guard let context = Drawing.context else { return }
        let radius = pitch * 0.45
        let dots = CGMutablePath()
        var x = origin.x
        for character in text.uppercased() {
            if let rows = glyphs[character] {
                for (row, line) in rows.enumerated() {
                    for (column, mark) in line.enumerated() where mark == "#" {
                        let center = CGPoint(x: x + CGFloat(column) * pitch + pitch / 2, y: origin.y + CGFloat(row) * pitch + pitch / 2)
                        dots.addEllipse(in: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
                    }
                }
            }
            x += 6 * pitch
        }
        context.saveGState()
        context.setFillColor(color.cgColor)
        context.addPath(dots)
        context.fillPath()
        context.restoreGState()
    }

    /// The effort as the word written in dots.
    static func effortWord(_ value: String?) -> String {
        switch value {
        case nil: "AUTO"
        case "off", "none": "OFF"
        case "minimal": "MIN"
        case "low": "LOW"
        case "medium": "MED"
        case "high": "HIGH"
        case "xhigh": "XHIGH"
        case "max": "MAX"
        case "ultra": "ULTRA"
        case let other?: other.uppercased()
        }
    }

    private static let glyphs: [Character: [String]] = [
        "A": [".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
        "B": ["####.", "#...#", "#...#", "####.", "#...#", "#...#", "####."],
        "C": [".###.", "#...#", "#....", "#....", "#....", "#...#", ".###."],
        "D": ["####.", "#...#", "#...#", "#...#", "#...#", "#...#", "####."],
        "E": ["#####", "#....", "#....", "####.", "#....", "#....", "#####"],
        "F": ["#####", "#....", "#....", "####.", "#....", "#....", "#...."],
        "G": [".###.", "#...#", "#....", "#.###", "#...#", "#...#", ".####"],
        "H": ["#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
        "I": [".###.", "..#..", "..#..", "..#..", "..#..", "..#..", ".###."],
        "J": ["..###", "...#.", "...#.", "...#.", "...#.", "#..#.", ".##.."],
        "K": ["#...#", "#..#.", "#.#..", "##...", "#.#..", "#..#.", "#...#"],
        "L": ["#....", "#....", "#....", "#....", "#....", "#....", "#####"],
        "M": ["#...#", "##.##", "#.#.#", "#.#.#", "#...#", "#...#", "#...#"],
        "N": ["#...#", "#...#", "##..#", "#.#.#", "#..##", "#...#", "#...#"],
        "O": [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
        "P": ["####.", "#...#", "#...#", "####.", "#....", "#....", "#...."],
        "Q": [".###.", "#...#", "#...#", "#...#", "#.#.#", "#..#.", ".##.#"],
        "R": ["####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"],
        "S": [".####", "#....", "#....", ".###.", "....#", "....#", "####."],
        "T": ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."],
        "U": ["#...#", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
        "V": ["#...#", "#...#", "#...#", "#...#", "#...#", ".#.#.", "..#.."],
        "W": ["#...#", "#...#", "#...#", "#.#.#", "#.#.#", "#.#.#", ".#.#."],
        "X": ["#...#", "#...#", ".#.#.", "..#..", ".#.#.", "#...#", "#...#"],
        "Y": ["#...#", "#...#", ".#.#.", "..#..", "..#..", "..#..", "..#.."],
        "Z": ["#####", "....#", "...#.", "..#..", ".#...", "#....", "#####"],
        "0": [".###.", "#...#", "#..##", "#.#.#", "##..#", "#...#", ".###."],
        "1": ["..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."],
        "2": [".###.", "#...#", "....#", "...#.", "..#..", ".#...", "#####"],
        "3": ["#####", "...#.", "..#..", "...#.", "....#", "#...#", ".###."],
        "4": ["...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."],
        "5": ["#####", "#....", "####.", "....#", "....#", "#...#", ".###."],
        "6": ["..##.", ".#...", "#....", "####.", "#...#", "#...#", ".###."],
        "7": ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."],
        "8": [".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."],
        "9": [".###.", "#...#", "#...#", ".####", "....#", "...#.", ".##.."]
    ]
}
