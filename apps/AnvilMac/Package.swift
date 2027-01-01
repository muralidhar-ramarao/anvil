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
    dependencies: [
        .package(url: "https://github.com/migueldeicaza/SwiftTerm.git", from: "1.12.0")
    ],
    targets: [
        .executableTarget(
            name: "AnvilMac",
            dependencies: [
                .product(name: "SwiftTerm", package: "SwiftTerm")
            ],
            path: "Sources/AnvilMac"
        ),
        .testTarget(
            name: "AnvilMacTests",
            dependencies: ["AnvilMac"],
            path: "Tests/AnvilMacTests"
        )
    ]
)
