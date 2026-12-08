// swift-tools-version: 5.9
import PackageDescription

// Exercise the viewer's production networking and transcript code on macOS.
let package = Package(
  name: "BridgeSyncViewer",
  platforms: [.iOS(.v17), .macOS(.v13)],
  targets: [
    .target(name: "BridgeSyncViewer", path: "BridgeSync",
            exclude: ["App.swift", "Keychain.swift", "Store.swift", "Views"]),
    .testTarget(name: "BridgeSyncViewerTests", dependencies: ["BridgeSyncViewer"], path: "Tests"),
  ]
)
