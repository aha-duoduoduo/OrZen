import OrZenKit
import SwiftUI

/// The calendar under the usage figures: a square a day, seven rows by weeks, shaded by the day's
/// tokens; or a bar a week, its tokens or the running total. Weeks reach back to the first day
/// with usage and fill the width; a square is at most `largest` points. Pointing at a day or a
/// week shows its numbers.
struct UsageCalendarView: View {
    var days: [UsageSummary.Day]
    var mode: UsageCalendarMode
    /// A day with usage was chosen, by its `2026-10-30`.
    var choose: (String) -> Void = { _ in }

    @State private var width: CGFloat = 0
    @State private var hovered: Int?

    private static let gap: CGFloat = 3
    private static let largest: CGFloat = 14
    private static let labels: CGFloat = 20
    /// The shades of a day with usage, by level, on the brightest text color.
    private static let shades: [Double] = [0.2, 0.38, 0.6, 0.9]

    var body: some View {
        let layout = Layout(width: width, first: days.first?.date)
        let grid = UsageCalendar(days: days, today: .now, weeks: layout.weeks)
        ZStack(alignment: .topLeading) {
            switch mode {
            case .daily: squares(grid, layout)
            case .weekly, .cumulative: bars(grid, layout, cumulative: mode == .cumulative)
            }
            months(grid, layout)
            // A button, as the settings window moves by its background and takes a plain click there.
            if mode == .daily {
                Button {
                    guard let hovered, hovered / 7 < grid.columns.count else { return }
                    let cell = grid.columns[hovered / 7][hovered % 7]
                    if !cell.future, cell.tokens > 0 { choose(cell.key) }
                } label: {
                    Color.clear.contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .frame(height: layout.height)
            }
        }
        // Over the squares alone, not the frame below, which starts above them; and the tip takes no
        // room, or it would push them down from the top rows.
        .overlay {
            ZStack(alignment: .topLeading) {
                Color.clear.allowsHitTesting(false)
                tip(grid, layout)
            }
        }
        .onContinuousHover { phase in
            switch phase {
            case .active(let point): hovered = layout.index(at: point, columns: grid.columns.count, daily: mode == .daily)
            case .ended: hovered = nil
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(height: layout.height + Self.labels)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .onChange(of: mode) { hovered = nil }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("用量日历"))
    }

    private func squares(_ grid: UsageCalendar, _ layout: Layout) -> some View {
        Canvas { context, _ in
            for (column, week) in grid.columns.enumerated() {
                for (row, cell) in week.enumerated() where !cell.future {
                    let path = Path(roundedRect: layout.cell(column, row), cornerRadius: layout.size * 0.28, style: .continuous)
                    let level = grid.level(cell)
                    context.fill(path, with: .color(level == 0 ? Color(Theme.sel) : Color(Theme.t1).opacity(Self.shades[level - 1])))
                    // Today, and the day pointed at, are ringed.
                    if hovered == column * 7 + row || Calendar.current.isDateInToday(cell.date) {
                        context.stroke(path, with: .color(Color(hovered == column * 7 + row ? Theme.t1 : Theme.t3)), lineWidth: 1)
                    }
                }
            }
        }
        .frame(height: layout.height)
    }

    /// A week's bar from the floor up; a week without any is a flat mark, so none and a little
    /// read apart. This week, and the one pointed at, are the brightest.
    private func bars(_ grid: UsageCalendar, _ layout: Layout, cumulative: Bool) -> some View {
        let totals = grid.weekTotals(cumulative: cumulative)
        let most = max(1, totals.max() ?? 1)
        return Canvas { context, _ in
            for (column, total) in totals.enumerated() {
                let height = total > 0 ? max(4, layout.height * total / most) : 2
                let rect = CGRect(x: layout.x(column), y: layout.height - height, width: layout.size, height: height)
                let bright = hovered == column || column == totals.count - 1
                context.fill(Path(roundedRect: rect, cornerRadius: min(layout.size * 0.28, height / 2), style: .continuous),
                             with: .color(Color(bright ? Theme.t1 : Theme.t3).opacity(total > 0 ? 1 : 0.45)))
            }
        }
        .frame(height: layout.height)
    }

    private func months(_ grid: UsageCalendar, _ layout: Layout) -> some View {
        ForEach(grid.months(), id: \.column) { mark in
            Text(verbatim: mark.date.formatted(.dateTime.month(.abbreviated)))
                .font(.orzenCap).foregroundStyle(Color(Theme.t3)).fixedSize()
                .offset(x: layout.x(mark.column), y: layout.height + 6)
        }
        .allowsHitTesting(false)
    }

    /// What the pointed day or week used, over its column, kept inside the calendar's width.
    @ViewBuilder private func tip(_ grid: UsageCalendar, _ layout: Layout) -> some View {
        if let hovered, let text = tipText(grid, hovered) {
            let column = mode == .daily ? hovered / 7 : hovered
            let row = mode == .daily ? hovered % 7 : 7
            Text(verbatim: text)
                .font(.orzenMeta).foregroundStyle(Color(Theme.t1)).fixedSize()
                .padding(.horizontal, 8).frame(height: 24)
                .background(Color(Theme.float), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Color(Theme.overlayEdge), lineWidth: 1))
                .alignmentGuide(.leading) { size in
                    -min(max(0, layout.x(column) + layout.size / 2 - size.width / 2), max(0, layout.width - size.width))
                }
                // Its own height and the gap above the square.
                .offset(y: (mode == .daily ? layout.y(row) : 0) - 30)
                .allowsHitTesting(false)
        }
    }

    private func tipText(_ grid: UsageCalendar, _ index: Int) -> String? {
        switch mode {
        case .daily:
            guard index / 7 < grid.columns.count else { return nil }
            let cell = grid.columns[index / 7][index % 7]
            guard !cell.future else { return nil }
            let date = cell.date.formatted(.dateTime.month().day().weekday(.abbreviated))
            guard cell.tokens > 0 else { return String(localized: "\(date) · 没有用量") }
            let requests = cell.requests > 0 ? String(localized: " · \(UsageNumber.compact(cell.requests)) 次请求") : ""
            return String(localized: "\(date) · \(UsageNumber.compact(cell.tokens)) Token") + requests
        case .weekly, .cumulative:
            guard index < grid.columns.count, let start = grid.columns[index].first?.date, let end = grid.columns[index].last?.date else { return nil }
            let total = grid.weekTotals(cumulative: mode == .cumulative)[index]
            if mode == .cumulative {
                return String(localized: "到 \(min(end, .now).formatted(.dateTime.month().day())) · 累计 \(UsageNumber.compact(total)) Token")
            }
            return "\((start..<end).formatted(.interval.month().day())) · " + String(localized: "\(UsageNumber.compact(total)) Token")
        }
    }

    /// Where the squares go: as many weeks as fill the width at `largest` points a square, or more
    /// to reach the first day with usage, up to a year.
    private struct Layout {
        var width: CGFloat
        var weeks: Int
        var size: CGFloat

        init(width: CGFloat, first: String?) {
            self.width = width
            let fitting = max(4, Int((width + UsageCalendarView.gap) / (UsageCalendarView.largest + UsageCalendarView.gap)))
            weeks = UsageCalendar.weeks(from: first, today: .now, minimum: min(53, fitting))
            size = width > 0 ? max(4, (width - UsageCalendarView.gap * CGFloat(weeks - 1)) / CGFloat(weeks)) : UsageCalendarView.largest
        }

        var height: CGFloat { y(7) - UsageCalendarView.gap }
        func x(_ column: Int) -> CGFloat { CGFloat(column) * (size + UsageCalendarView.gap) }
        func y(_ row: Int) -> CGFloat { CGFloat(row) * (size + UsageCalendarView.gap) }
        func cell(_ column: Int, _ row: Int) -> CGRect { CGRect(x: x(column), y: y(row), width: size, height: size) }

        /// The day (column × 7 + row) or the week under the point.
        func index(at point: CGPoint, columns: Int, daily: Bool) -> Int? {
            let column = Int(point.x / (size + UsageCalendarView.gap))
            guard point.x >= 0, column < columns, point.y >= 0, point.y < height else { return nil }
            return daily ? column * 7 + min(6, Int(point.y / (size + UsageCalendarView.gap))) : column
        }
    }
}
