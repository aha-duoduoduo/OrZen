import Foundation
import Testing
@testable import OrZenKit

struct UsageCalendarTests {
    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.firstWeekday = 2
        calendar.timeZone = TimeZone(identifier: "Asia/Shanghai")!
        return calendar
    }

    private func date(_ text: String) -> Date { UsageCalendar.dayFormat(calendar.timeZone).date(from: text)! }

    @Test func weeksEndOnTodaysWeekAndStartOnMonday() {
        // 2026-10-30 is a Friday.
        let days = [UsageSummary.Day(date: "2026-10-30", tokens: 400, requests: 2), UsageSummary.Day(date: "2026-10-19", tokens: 100, requests: nil)]
        let grid = UsageCalendar(days: days, today: date("2026-10-30"), weeks: 3, calendar: calendar)
        #expect(grid.columns.count == 3)
        #expect(grid.columns[0][0].key == "2026-10-12")
        #expect(grid.columns[2][4].key == "2026-10-30" && grid.columns[2][4].tokens == 400 && !grid.columns[2][4].future)
        #expect(grid.columns[2][5].future)
        #expect(grid.columns[1][0].tokens == 100)
        #expect(grid.most == 400)
        // A quarter of the busiest day is halfway up the shades.
        #expect(grid.level(grid.columns[1][0]) == 3)
        #expect(grid.level(grid.columns[2][4]) == 4)
        #expect(grid.level(grid.columns[0][0]) == 0)
        #expect(grid.weekTotals(cumulative: false) == [0, 100, 400])
        #expect(grid.weekTotals(cumulative: true) == [0, 100, 500])
    }

    @Test func weeksReachBackToTheFirstDayWithinAYear() {
        let today = date("2026-10-30")
        #expect(UsageCalendar.weeks(from: nil, today: today, minimum: 26, calendar: calendar) == 26)
        #expect(UsageCalendar.weeks(from: "2026-10-01", today: today, minimum: 26, calendar: calendar) == 26)
        #expect(UsageCalendar.weeks(from: "2026-06-02", today: today, minimum: 10, calendar: calendar) == 22)
        #expect(UsageCalendar.weeks(from: "2024-01-01", today: today, minimum: 10, calendar: calendar) == 53)
    }

    @Test func monthsMarkTheirFirstColumnWithoutCrowding() {
        let grid = UsageCalendar(days: [], today: date("2026-10-30"), weeks: 12, calendar: calendar)
        let months = grid.months().map { calendar.component(.month, from: $0.date) }
        // The first column is in August; September and October follow.
        #expect(months == [8, 9, 10])
    }

    @Test func aMonthBegunBeforeTheCalendarGivesWayToTheNext() {
        // 12 weeks to 2026-12-16 start on Monday 2026-09-28: one column of September, then October
        // from the next. September gives way, so October is named.
        let grid = UsageCalendar(days: [], today: date("2026-12-16"), weeks: 12, calendar: calendar)
        let months = grid.months().map { calendar.component(.month, from: $0.date) }
        #expect(months == [10, 11, 12])
    }
}
