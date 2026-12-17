// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "AnvilMac",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(name: "AnvilMac", targets: ["AnvilMac"])
    ],
    targets: [
        .executableTarget(
            name: "AnvilMac",
            path: "Sources/AnvilMac"
        ),
        .testTarget(
            name: "AnvilMacTests",
            dependencies: ["AnvilMac"],
            path: "Tests/AnvilMacTests"
        )
    ]
)
