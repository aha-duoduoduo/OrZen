import Foundation

extension String {
    /// Chinese with a name set into it: the space written beside the name stays only where the
    /// name meets Chinese with a Latin letter or a digit (“Studio 的设置”, “测试机的设置”).
    public var spacedName: String {
        replacingOccurrences(of: #"(\p{Han}) (?=\p{Han})"#, with: "$1", options: .regularExpression)
    }
}
