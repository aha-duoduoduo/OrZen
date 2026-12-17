import Foundation

extension String {
    public var spacedName: String {
        replacingOccurrences(of: #"(\p{Han}) (?=\p{Han})"#, with: "$1", options: .regularExpression)
    }
}
