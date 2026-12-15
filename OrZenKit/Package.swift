// swift-tools-version: 6.2
// Shared by the Mac, iPad and iPhone apps: the Host protocol, the client connection, and the
// transcript model that turns a conversation's records into rows to draw.
import PackageDescription

let package = Package(
    name: "OrZenKit",
    defaultLocalization: "zh-Hans",
    platforms: [.macOS(.v26), .iOS(.v26)],
    products: [
        .library(name: "OrZenKit", targets: ["OrZenKit"]),
        .library(name: "OrZenVoiceCore", targets: ["OrZenVoiceCore"])
    ],
    dependencies: [
        .package(url: "https://github.com/swiftlang/swift-markdown.git", from: "0.7.0")
    ],
    targets: [
        .target(name: "OrZenKit", dependencies: [.product(name: "Markdown", package: "swift-markdown")],
                resources: [.process("Localizable.xcstrings")]),
        .binaryTarget(
            name: "onnxruntime",
            path: "Vendor/onnxruntime.xcframework"
        ),
        .target(
            name: "COrZenONNX",
            dependencies: ["onnxruntime"],
            path: "Sources/COrZenONNX",
            publicHeadersPath: "include",
            linkerSettings: [
                .linkedFramework("CoreML"),
                .linkedFramework("Network"),
                .linkedFramework("Accelerate"),
                .linkedLibrary("c++"),
                .linkedLibrary("bz2"),
                .linkedLibrary("z")
            ]
        ),
        .target(name: "OrZenVoiceCore", dependencies: ["COrZenONNX"]),
        .testTarget(name: "OrZenKitTests", dependencies: ["OrZenKit"]),
        .testTarget(name: "OrZenVoiceCoreTests", dependencies: ["OrZenVoiceCore"])
    ],
    cxxLanguageStandard: .cxx17
)
