import Foundation

/// The usage page's calendar: seven rows, Monday first, by weeks, this week the last column.
/// Dates only; the page draws it.
public struct UsageCalendar: Sendable, Equatable {
    public struct Cell: Sendable, Equatable {
        public var date: Date
        /// `2026-10-30`, as the summary names its days.
        public var key: String
        public var tokens: Double
        public var requests: Double
        /// After today, in this week's column.
        public var future: Bool
    }

    public var columns: [[Cell]]
    /// The busiest day's tokens.
    public var most: Double
    public var calendar: Calendar

    /// The weeks up to today's, `weeks` of them.
    public init(days: [UsageSummary.Day], today: Date, weeks: Int, calendar: Calendar = UsageCalendar.calendar) {
        let byDate = Dictionary(days.map { ($0.date, $0) }, uniquingKeysWith: { first, _ in first })
        let format = Self.dayFormat(calendar.timeZone)
        let end = calendar.startOfDay(for: today)
        let monday = calendar.dateInterval(of: .weekOfYear, for: end)?.start ?? end
        let start = calendar.date(byAdding: .weekOfYear, value: -(max(1, weeks) - 1), to: monday) ?? monday
        var columns: [[Cell]] = []
        var most = 0.0
        for week in 0..<max(1, weeks) {
            var column: [Cell] = []
            for weekday in 0..<7 {
                let date = calendar.date(byAdding: .day, value: week * 7 + weekday, to: start) ?? start
                let key = format.string(from: date)
                let day = byDate[key]
                most = max(most, day?.tokens ?? 0)
                column.append(Cell(date: date, key: key, tokens: day?.tokens ?? 0, requests: day?.requests ?? 0, future: date > end))
            }
            columns.append(column)
        }
        self.columns = columns
        self.most = most
        self.calendar = calendar
    }

    /// Weeks back to the first day with usage, at least `minimum`, at most a year.
    public static func weeks(from first: String?, today: Date, minimum: Int, calendar: Calendar = UsageCalendar.calendar) -> Int {
        guard let first, let date = dayFormat(calendar.timeZone).date(from: first),
              let start = calendar.dateInterval(of: .weekOfYear, for: date)?.start,
              let end = calendar.dateInterval(of: .weekOfYear, for: today)?.start else { return minimum }
        let days = calendar.dateComponents([.day], from: start, to: end).day ?? 0
        return min(53, max(minimum, Int((Double(days) / 7).rounded()) + 1))
    }

    /// A cell's shade: 0 for none, then 1 to `levels` by the square root of its share of the
    /// busiest day, so a quiet day still shows beside a heavy one.
    public func level(_ cell: Cell, levels: Int = 4) -> Int {
        guard cell.tokens > 0, most > 0 else { return 0 }
        return min(levels, max(1, Int((cell.tokens / most).squareRoot() * Double(levels)) + 1))
    }

    /// Each week's tokens, or the running total to the end of each week.
    public func weekTotals(cumulative: Bool) -> [Double] {
        var running = 0.0
        return columns.map { column in
            let total = column.reduce(0) { $0 + $1.tokens }
            running += total
            return cumulative ? running : total
        }
    }

    /// The columns where a month begins, each with its first day. Only the first column's month can
    /// crowd the next one (it may have begun before the calendar did): it gives way, so no whole
    /// month goes unnamed.
    public func months(gap: Int = 3) -> [(column: Int, date: Date)] {
        var marks: [(column: Int, date: Date)] = []
        var month = -1
        for (index, column) in columns.enumerated() {
            guard let first = column.first else { continue }
            let current = calendar.component(.month, from: first.date)
            guard current != month else { continue }
            month = current
            if let last = marks.last, index - last.column < gap { marks.removeLast() }
            marks.append((index, first.date))
        }
        return marks
    }

    /// Weeks start on Monday, in this device's time zone, as the summary's days are asked for.
    public static var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.firstWeekday = 2
        calendar.timeZone = .current
        return calendar
    }

    /// A day as the Host names it, `2026-10-30`, in `timeZone`.
    public static func dayFormat(_ timeZone: TimeZone = .current) -> DateFormatter {
        let format = DateFormatter()
        format.calendar = Calendar(identifier: .gregorian)
        format.timeZone = timeZone
        format.locale = Locale(identifier: "en_US_POSIX")
        format.dateFormat = "yyyy-MM-dd"
        return format
    }

    /// Days in a row among `active`, named as `dayFormat` names them, up to today, or to yesterday
    /// while today has none yet.
    public static func streak(_ active: Set<String>, today: Date, calendar: Calendar = UsageCalendar.calendar) -> Int {
        let format = dayFormat(calendar.timeZone)
        let key = { (back: Int) in calendar.date(byAdding: .day, value: -back, to: today).map(format.string) ?? "" }
        let start = active.contains(key(0)) ? 0 : 1
        var count = 0
        while active.contains(key(start + count)) { count += 1 }
        return count
    }
}
