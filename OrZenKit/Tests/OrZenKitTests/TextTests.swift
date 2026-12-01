import Foundation
import Testing
@testable import OrZenKit

/// The words the transcript writes besides Markdown: times and durations, mentions of files.
struct TextTests {
    @Test func timeTexts() {
        let now = TimeText.date("2026-10-20T10:00:00.000Z")!
        let chinese = Locale(identifier: "zh-Hans"), english = Locale(identifier: "en")
        #expect(TimeText.ago("2026-10-20T09:59:30.000Z", now: now, locale: english) == "now")
        #expect(TimeText.ago("2026-10-20T09:57:00.000Z", now: now, locale: chinese) == "3 分钟")
        #expect(TimeText.ago("2026-10-20T09:57:00.000Z", now: now, locale: english) == "3m")
        #expect(TimeText.duration(milliseconds: 128_000, locale: chinese) == "2 分钟 8 秒")
        #expect(TimeText.clock(seconds: 48) == "0:48")
        // A reset today says its time; tomorrow and the day after say so, within the week the
        // weekday, then the date, each with the time.
        let time = { (iso: String) in TimeText.date(iso)!.formatted(.dateTime.hour().minute().locale(chinese)) }
        let noon = Calendar.current.date(bySettingHour: 12, minute: 0, second: 0, of: now)!
        #expect(TimeText.reset(noon.addingTimeInterval(4 * 3600), now: noon, locale: chinese) == "16:00")
        #expect(TimeText.reset(noon.addingTimeInterval(22 * 3600), now: noon, locale: chinese) == "明天 10:00")
        #expect(TimeText.reset(noon.addingTimeInterval(52 * 3600), now: noon, locale: chinese) == "后天 16:00")
        #expect(TimeText.reset(noon.addingTimeInterval(72 * 3600), now: noon, locale: chinese)
            == "\(TimeText.weekday(noon.addingTimeInterval(72 * 3600), locale: chinese)) 12:00")
        #expect(TimeText.reset("2026-10-23T12:00:00.000Z", now: now, locale: chinese) == "周五 \(time("2026-10-23T12:00:00.000Z"))")
        #expect(TimeText.reset("2026-10-27T12:00:00.000Z", now: now, locale: chinese) == "10月27日 \(time("2026-10-27T12:00:00.000Z"))")
        // A moment before the hour is the hour.
        #expect(TimeText.reset("2026-10-23T11:59:59.853Z", now: now, locale: chinese) == "周五 \(time("2026-10-23T12:00:00.000Z"))")
    }

    /// A mention starts a word and runs to the next space, or to its closing quote; an address
    /// with “@” inside a word is not one.
    @Test func mentionsAreSetApart() {
        let runs = Mentions.runs("看看 @README.md 和 @\"my notes.txt\"，发给 a@b.com @")
        #expect(runs.map(\.text) == ["看看 ", "@README.md", " 和 ", "@\"my notes.txt\"", "，发给 a@b.com @"])
        #expect(runs.map(\.code) == [false, true, false, true, false])
    }
}
