// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "StoryTimeThumbnailTransport",
  platforms: [.macOS(.v12), .iOS(.v15)],
  targets: [
    .target(
      name: "StoryTimeThumbnailTransport",
      path: ".",
      exclude: ["StoryTimeThumbnail.podspec", "StoryTimeThumbnailModule.swift", "Tests"],
      sources: ["ThumbnailTransport.swift"]
    ),
    .testTarget(
      name: "StoryTimeThumbnailTransportTests",
      dependencies: ["StoryTimeThumbnailTransport"],
      path: "Tests"
    ),
  ]
)
