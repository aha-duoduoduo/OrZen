// swiftc -O -o build/mac-message-menu scripts/mac-message-menu.swift
// build/mac-message-menu <item>: the test copy does what that item of the menu of the last of your
// messages in the conversation it shows does (编辑后重来, 从这里重来, 从这里分出新对话), as a click on it
// would. The menu itself takes the keyboard while open, which a test in the background must not.
import Foundation

guard CommandLine.arguments.count == 2 else {
    FileHandle.standardError.write("用法：mac-message-menu <菜单项>\n".data(using: .utf8)!)
    exit(64)
}
DistributedNotificationCenter.default().postNotificationName(.init("orzen.test.messageMenu"), object: CommandLine.arguments[1],
                                                             userInfo: nil, deliverImmediately: true)
