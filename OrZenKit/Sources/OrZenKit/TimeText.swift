import Foundation
import Synchronization

/// The short time texts the design uses, in the system's language: "刚刚", "3分钟", "昨天", "周一",
/// and durations such as "34秒" and "2分钟8秒".
public enum TimeText {
    private static let fractional = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
    private static let whole = Date.ISO8601FormatStyle()

    public static func date(_ iso: String?) -> Date? {
        guard let iso, !iso.isEmpty else { return nil }
        if let date = dates.withLock({ $0[iso] }) { return date }
        guard let date = (try? fractional.parse(iso)) ?? (try? whole.parse(iso)) else { return nil }
        dates.withLock { if $0.count >= 4000 { $0.removeAll(keepingCapacity: true) }; $0[iso] = date }
        return date
    }

    /// A list shows the same times again on every change, and parsing and formatting them is
    /// the slow part of its rows: each kept once.
    private static let dates = Mutex<[String: Date]>([:])
    private static let units = Mutex<[String: String]>([:])

    /// "3 分钟", "2 小时": `unit` is minutes or hours.
    private static func count(_ value: Int, _ unit: Duration.UnitsFormatStyle.Unit, locale: Locale) -> String {
        let key = "\(locale.identifier)|\(unit == .minutes ? "m" : "h")|\(value)"
        if let text = units.withLock({ $0[key] }) { return text }
        let seconds = value * (unit == .minutes ? 60 : 3600)
        let text = spaced(Duration.seconds(seconds).formatted(.units(allowed: [unit], width: .narrow).locale(locale)))
        units.withLock { $0[key] = text }
        return text
    }

    /// How long ago, at a list row's end, in the system's language: "刚刚", "3分钟", "2小时", "昨天",
    /// "周一", "10月12日", "2025年10月".
    public static func ago(_ iso: String?, now: Date = .now, calendar: Calendar = .current, locale: Locale = .current) -> String {
        guard let date = date(iso) else { return "" }
        let seconds = now.timeIntervalSince(date)
        if seconds < 60 { return String(localized: "刚刚", bundle: .module, locale: locale, comment: "A moment ago, at the end of a list row") }
        if seconds < 3600 { return count(Int(seconds / 60), .minutes, locale: locale) }
        if calendar.isDate(date, inSameDayAs: now) { return count(Int(seconds / 3600), .hours, locale: locale) }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: yesterday) {
            return String(localized: "昨天", bundle: .module, locale: locale, comment: "At the end of a list row")
        }
        if seconds < 6 * 86400 { return weekday(date, locale: locale) }
        if calendar.component(.year, from: date) == calendar.component(.year, from: now) {
            return date.formatted(.dateTime.month(.abbreviated).day().locale(locale))
        }
        return date.formatted(.dateTime.year().month(.abbreviated).locale(locale))
    }

    /// The start of the minute: the "now" every list measures its times from, so the sidebar,
    /// the search panel and the new page say the same of the same conversation.
    public static func minute(_ date: Date = .now) -> Date {
        Date(timeIntervalSinceReferenceDate: (date.timeIntervalSinceReferenceDate / 60).rounded(.down) * 60)
    }

    public static func weekday(_ date: Date, locale: Locale = .current) -> String {
        date.formatted(.dateTime.weekday(.abbreviated).locale(locale))
    }

    /// A finished turn: "34 秒", "2 分钟 8 秒", "1 小时 5 分钟"; numbers spaced from Chinese
    /// words, as the app's own sentences write them ("最近 7 天").
    public static func duration(milliseconds: Double, locale: Locale = .current) -> String {
        let total = max(0, Int((milliseconds / 1000).rounded()))
        return spaced(Duration.seconds(total).formatted(.units(allowed: [.hours, .minutes, .seconds], width: .abbreviated, maximumUnitCount: 2)
            .locale(locale)))
    }

    /// A number spaced from the Chinese word next to it, as the app's own sentences write them;
    /// the system's units come without. Dates (“10月12日”) keep their own way.
    static func spaced(_ text: String) -> String {
        text.replacingOccurrences(of: #"(?<=\d)(?=\p{Han})|(?<=\p{Han})(?=\d)"#, with: " ", options: .regularExpression)
    }

    /// How long ago, said in full where a bare time could read as a duration: "25 分钟前".
    public static func since(_ iso: String?, now: Date = .now, locale: Locale = .current) -> String {
        guard let date = date(iso) else { return "" }
        let formatter = RelativeDateTimeFormatter()
        formatter.locale = locale
        formatter.unitsStyle = .full
        formatter.dateTimeStyle = .named
        return spaced(formatter.localizedString(for: date, relativeTo: now))
    }

    /// When an answer came, under it: the time today ("14:32"), "昨天 14:32", the weekday within the
    /// week ("周四 14:32"), the date this year ("10月12日 14:32"), the year before that.
    public static func stamp(_ iso: String?, now: Date = .now, calendar: Calendar = .current, locale: Locale = .current) -> String {
        guard let date = date(iso) else { return "" }
        let time = date.formatted(.dateTime.hour().minute().locale(locale))
        if calendar.isDate(date, inSameDayAs: now) { return time }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: yesterday) {
            return String(localized: "昨天", bundle: .module, locale: locale, comment: "At the end of a list row") + " " + time
        }
        if now.timeIntervalSince(date) < 6 * 86400 { return weekday(date, locale: locale) + " " + time }
        if calendar.component(.year, from: date) == calendar.component(.year, from: now) {
            return date.formatted(.dateTime.month(.abbreviated).day().locale(locale)) + " " + time
        }
        return date.formatted(.dateTime.year().month(.abbreviated).day().locale(locale)) + " " + time
    }

    /// A running turn's clock: "0:48", "12:05", "1:02:03".
    public static func clock(seconds: Double) -> String {
        let total = max(0, Int(seconds))
        if total < 3600 { return "\(total / 60):\(String(format: "%02d", total % 60))" }
        return "\(total / 3600):\(String(format: "%02d", total % 3600 / 60)):\(String(format: "%02d", total % 60))"
    }

    /// When a usage window resets or a limit lifts.
    public static func reset(_ iso: String?, now: Date = .now, locale: Locale = .current) -> String? {
        date(iso).map { reset($0, now: now, locale: locale) }
    }

    /// The time today ("22:44"), with 明天 or 后天 ("明天 16:00"), with the weekday within the week
    /// ("周四 06:00"), with the date past that: a five-hour window said as a weekday told nothing,
    /// tomorrow's time alone read as today's, a weekday a week off reads as this week's, and a day
    /// alone left the hour to guess.
    public static func reset(_ date: Date, now: Date = .now, locale: Locale = .current) -> String {
        // Limits reset a moment before the hour (05:59:59.85): to the nearest minute, that is 06:00.
        let date = Date(timeIntervalSinceReferenceDate: (date.timeIntervalSinceReferenceDate / 60).rounded() * 60)
        let calendar = Calendar.current
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: now), to: calendar.startOfDay(for: date)).day ?? 0
        let time = date.formatted(.dateTime.hour().minute().locale(locale))
        if days <= 0 { return time }
        let day: String
        switch days {
        case 1, 2:
            let formatter = RelativeDateTimeFormatter()
            formatter.locale = locale
            formatter.dateTimeStyle = .named
            day = formatter.localizedString(from: DateComponents(day: days))
        case ..<7: day = weekday(date, locale: locale)
        default: day = date.formatted(.dateTime.month(.abbreviated).day().locale(locale))
        }
        return "\(day) \(time)"
    }

}
