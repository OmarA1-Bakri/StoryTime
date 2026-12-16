import Foundation
import XCTest
@testable import StoryTimeThumbnailTransport

private let gateway = "https://gateway.storytime.test/api/replay"
private let bearer = "Bearer synthetic.token"
private let playback = "synthetic_playback"
private let illustrationURL = "https://gateway.storytime.test/api/chapter-illustration"
private let webp = Data(base64Encoded:
  "UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoCAAIAAgA0JaACdLoAA5gA/vjdX/+Rx/+Rx/+Rx/8jj9SMMXMgAA=="
)!
private let jpeg = Data(base64Encoded:
  "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMQD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABwEBAQAAAAAAAAAAAAAAAAAABQcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAQABADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCOAL+Kf//Z"
)!

final class ThumbnailTransportTests: XCTestCase {
  private var transport: ThumbnailTransport!
  private var sessionInvalidated: XCTestExpectation!

  override func setUp() {
    let invalidated = expectation(description: "thumbnail URLSession invalidated")
    sessionInvalidated = invalidated
    transport = ThumbnailTransport(protocolClasses: [FixtureProtocol.self]) {
      invalidated.fulfill()
    }
  }

  override func tearDown() {
    if transport != nil { closeTransport() }
    FixtureProtocol.install()
  }

  func testExactRequestReturnsBareJPEGWithoutCacheOrCookies() {
    let requests = expectation(description: "two requests reach the gateway")
    requests.expectedFulfillmentCount = 2
    FixtureProtocol.install(start: { fixture in
      XCTAssertEqual(fixture.request.url?.absoluteString, "\(gateway)/valid/thumbnail")
      XCTAssertEqual(fixture.request.httpMethod, "GET")
      XCTAssertEqual(fixture.request.value(forHTTPHeaderField: "Authorization"), bearer)
      XCTAssertEqual(fixture.request.value(forHTTPHeaderField: "X-StoryTime-Playback-Id"), playback)
      XCTAssertEqual(fixture.request.value(forHTTPHeaderField: "Cache-Control"), "no-store")
      XCTAssertNil(fixture.request.value(forHTTPHeaderField: "Cookie"))
      XCTAssertFalse(fixture.request.httpShouldHandleCookies)
      requests.fulfill()
      fixture.respond(headers: [
        "Content-Type": "image/jpeg", "Content-Length": "\(jpeg.count)",
        "Cache-Control": "public, max-age=600", "Set-Cookie": "fixture=value; Secure; Path=/"
      ], chunks: [jpeg], cachePolicy: .allowed)
    })

    for id in ["first", "second"] {
      let done = expectation(description: id)
      fetch(id, chapter: "valid") { value in
        XCTAssertEqual(value, jpeg.base64EncodedString())
        done.fulfill()
      }
      wait(for: [done], timeout: 2)
    }
    wait(for: [requests], timeout: 2)
  }

  func testRedirectFixtureCanReachSinkWithOrdinaryURLSession() {
    let source = URL(string: "\(gateway)/redirect/thumbnail")!
    let sink = URL(string: "https://sink.storytime.test/redirect-target")!
    let reached = expectation(description: "ordinary URLSession follows the fixture redirect")
    FixtureProtocol.install(start: { fixture in
      if fixture.request.url == source {
        fixture.redirect(to: sink, status: 307)
      } else {
        XCTAssertEqual(fixture.request.url, sink)
        fixture.respond(chunks: [jpeg])
        reached.fulfill()
      }
    })
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [FixtureProtocol.self]
    let session = URLSession(configuration: configuration)
    defer { session.invalidateAndCancel() }
    let done = expectation(description: "ordinary response completes")
    session.dataTask(with: source) { bytes, _, error in
      XCTAssertNil(error)
      XCTAssertEqual(bytes, jpeg)
      done.fulfill()
    }.resume()
    wait(for: [reached, done], timeout: 2)
  }

  func testRedirectsSendZeroRequestsToSameOriginOrCrossOriginSink() {
    let crossOrigin = URL(string: "https://sink.storytime.test/redirect-target")!
    let sameOrigin = URL(string: "\(gateway)/sink/thumbnail")!
    let sources = expectation(description: "gateway returned both redirects")
    sources.expectedFulfillmentCount = 2
    FixtureProtocol.install(start: { fixture in
      switch fixture.request.url?.path {
      case "/api/replay/cross/thumbnail":
        XCTAssertEqual(fixture.request.value(forHTTPHeaderField: "X-StoryTime-Playback-Id"), playback)
        fixture.redirect(to: crossOrigin, status: 307)
        sources.fulfill()
      case "/api/replay/same/thumbnail":
        XCTAssertEqual(fixture.request.value(forHTTPHeaderField: "Authorization"), bearer)
        fixture.redirect(to: sameOrigin, status: 302)
        sources.fulfill()
      default:
        XCTFail("Redirect sink received a forwarded request")
        fixture.respond(chunks: [jpeg])
      }
    })

    let refused = expectation(description: "both redirects resolve nil")
    refused.expectedFulfillmentCount = 2
    for chapter in ["cross", "same"] {
      fetch(chapter, chapter: chapter) { value in
        XCTAssertNil(value)
        refused.fulfill()
      }
    }
    wait(for: [sources, refused], timeout: 2)
    closeTransport()
  }

  func testRejectsWrongStatusMIMEEncodingAndAdvertisedLength() {
    let replies: [(Int, [String: String], [Data])] = [
      (206, ["Content-Type": "image/jpeg"], [jpeg]),
      (200, ["Content-Type": "image/png"], [jpeg]),
      (200, ["Content-Type": "image/jpeg; charset=utf-8"], [jpeg]),
      (200, ["Content-Type": "image/jpeg", "Content-Encoding": "gzip"], [jpeg]),
      (200, ["Content-Type": "image/jpeg", "Content-Length": "0"], []),
      (200, ["Content-Type": "image/jpeg", "Content-Length": "262145"], [jpeg]),
      (200, ["Content-Type": "image/jpeg"], []),
      (200, ["Content-Type": "image/jpeg", "Content-Length": "\(jpeg.count + 1)"], [jpeg])
    ]
    FixtureProtocol.install(start: { fixture in
      let segments = fixture.request.url!.pathComponents
      let (status, headers, chunks) = replies[Int(segments[3])!]
      fixture.respond(status: status, headers: headers, chunks: chunks)
    })

    let refused = expectation(description: "all malformed responses resolve nil")
    refused.expectedFulfillmentCount = replies.count
    for index in replies.indices {
      fetch("\(index)", chapter: "\(index)") { value in
        XCTAssertNil(value)
        refused.fulfill()
      }
    }
    wait(for: [refused], timeout: 2)
  }

  func testStreamOverLimitIsCancelledBeforeEOF() {
    let stopped = expectation(description: "oversized fixture is stopped before EOF")
    FixtureProtocol.install(start: { fixture in
      fixture.respond(chunks: [Data(count: ThumbnailTransport.maxBytes), Data(count: 1)], finish: false)
    }, stop: { _ in stopped.fulfill() })

    let done = expectation(description: "oversized stream resolves nil")
    fetch("large", chapter: "large") { value in
      XCTAssertNil(value)
      done.fulfill()
    }
    wait(for: [done, stopped], timeout: 2)
  }

  func testCancelAfterPartialResponseDoesNotAffectAnotherTransfer() {
    let started = expectation(description: "cancelled transfer reached its body barrier")
    let stopped = expectation(description: "cancel stops the underlying transfer")
    FixtureProtocol.install(start: { fixture in
      if fixture.request.url?.path == "/api/replay/held/thumbnail" {
        fixture.respond(chunks: [Data(jpeg.prefix(3))], finish: false)
        started.fulfill()
      } else {
        fixture.respond(chunks: [jpeg])
      }
    }, stop: { fixture in
      if fixture.request.url?.path == "/api/replay/held/thumbnail" { stopped.fulfill() }
    })

    let cancelled = expectation(description: "cancelled transfer resolves once with nil")
    fetch("held", chapter: "held") { value in
      XCTAssertNil(value)
      cancelled.fulfill()
    }
    wait(for: [started], timeout: 2)

    let duplicate = expectation(description: "duplicate active ID is refused")
    fetch("held", chapter: "duplicate") { value in
      XCTAssertNil(value)
      duplicate.fulfill()
    }
    let concurrent = expectation(description: "other ID returns the complete JPEG")
    fetch("other", chapter: "other") { value in
      XCTAssertEqual(value, jpeg.base64EncodedString())
      concurrent.fulfill()
    }
    transport.cancel(id: "held")
    transport.cancel(id: "held")
    wait(for: [duplicate, cancelled, stopped, concurrent], timeout: 2)

    let reused = expectation(description: "new transfer can reuse the settled ID")
    fetch("held", chapter: "replacement") { value in
      XCTAssertEqual(value, jpeg.base64EncodedString())
      reused.fulfill()
    }
    wait(for: [reused], timeout: 2)
  }

  func testCloseCancelsActiveTransferAndRefusesNewOnes() {
    let started = expectation(description: "fixture started")
    let stopped = expectation(description: "teardown stopped the fixture")
    FixtureProtocol.install(start: { fixture in
      XCTAssertEqual(fixture.request.url?.path, "/api/replay/active/thumbnail")
      fixture.respond(chunks: [Data(jpeg.prefix(3))], finish: false)
      started.fulfill()
    }, stop: { _ in stopped.fulfill() })

    let active = expectation(description: "active transfer resolves nil")
    fetch("active", chapter: "active") { value in
      XCTAssertNil(value)
      active.fulfill()
    }
    wait(for: [started], timeout: 2)
    transport.close()
    let refused = expectation(description: "new transfer resolves nil")
    fetch("new", chapter: "new") { value in
      XCTAssertNil(value)
      refused.fulfill()
    }
    wait(for: [active, stopped, refused], timeout: 2)
  }

  func testInvalidURLOrHeaderIsRejectedBeforeAnyRequest() {
    FixtureProtocol.install(start: { fixture in
      XCTFail("Invalid input reached the URL loading system")
      fixture.respond(chunks: [jpeg])
    })
    let valid = "\(gateway)/valid/thumbnail"
    let urls = [
      "http://gateway.storytime.test/api/replay/valid/thumbnail",
      "https://user@gateway.storytime.test/api/replay/valid/thumbnail",
      "https://gateway.storytime.test:0/api/replay/valid/thumbnail",
      "https://gateway.storytime.test/prefix/api/replay/valid/thumbnail",
      "\(gateway)/valid/video", "\(gateway)/%76alid/thumbnail", "\(gateway)/../thumbnail",
      "\(valid)?", "\(valid)#", "\(valid)/", "\(valid)\n"
    ]
    let refused = expectation(description: "invalid input resolves nil")
    refused.expectedFulfillmentCount = urls.count + 2
    let check: (String?) -> Void = { value in
      XCTAssertNil(value)
      refused.fulfill()
    }
    for (index, url) in urls.enumerated() { fetch("\(index)", url: url, completion: check) }
    fetch("bearer", url: valid, authorization: "Bearer token\r\nCookie: x", completion: check)
    fetch("playback", url: valid, playbackId: "grant with spaces", completion: check)
    wait(for: [refused], timeout: 2)
  }

  func testPlayedSendsEmptyPOSTAndAcceptsOnlyNoContent() {
    let requests = FixtureRequests()
    let target = "\(gateway)/valid/played"
    FixtureProtocol.install(start: { fixture in
      requests.record(fixture.request.url!)
      XCTAssertEqual(fixture.request.url?.absoluteString, target)
      XCTAssertEqual(fixture.request.httpMethod, "POST")
      XCTAssertEqual(fixture.request.value(forHTTPHeaderField: "Authorization"), bearer)
      XCTAssertEqual(fixture.request.value(forHTTPHeaderField: "X-StoryTime-Playback-Id"), playback)
      XCTAssertNil(fixture.request.httpBody)
      XCTAssertNil(fixture.request.httpBodyStream)
      XCTAssertNil(fixture.request.value(forHTTPHeaderField: "Cookie"))
      XCTAssertNil(fixture.request.value(forHTTPHeaderField: "Accept"))
      XCTAssertNil(fixture.request.value(forHTTPHeaderField: "Accept-Encoding"))
      XCTAssertFalse(fixture.request.httpShouldHandleCookies)
      XCTAssertEqual(fixture.request.cachePolicy, .reloadIgnoringLocalCacheData)
      fixture.respond(status: 204, headers: [
        "Cache-Control": "public, max-age=600", "Set-Cookie": "fixture=value; Secure; Path=/"
      ], chunks: [], cachePolicy: .allowed)
    })

    for id in ["first", "second"] {
      let done = expectation(description: "HTTP 204 resolves true")
      reportPlayed(id, url: target) { value in
        XCTAssertTrue(value)
        done.fulfill()
      }
      wait(for: [done], timeout: 2)
    }
    closeTransport()
    XCTAssertEqual(requests.counts, [URL(string: target)!: 2])
  }

  func testPlayedRejectsInvalidURLAndHeadersWithoutSending() {
    let requests = FixtureRequests()
    FixtureProtocol.install(start: { fixture in
      requests.record(fixture.request.url!)
      fixture.respond(status: 204, headers: [:], chunks: [])
    })
    let valid = "\(gateway)/valid/played"
    let urls = [
      "http://gateway.storytime.test/api/replay/valid/played",
      "https://user@gateway.storytime.test/api/replay/valid/played",
      "https://gateway.storytime.test:65536/api/replay/valid/played",
      "https://gateway.storytime.test/prefix/api/replay/valid/played",
      "\(gateway)/valid/thumbnail", "\(gateway)/%76alid/played", "\(gateway)/../played",
      "\(valid)?", "\(valid)?private=value", "\(valid)#", "\(valid)#fragment", "\(valid)/", "\(valid)\n"
    ]
    let refused = expectation(description: "invalid input resolves false")
    refused.expectedFulfillmentCount = urls.count + 3
    let check: (Bool) -> Void = { value in
      XCTAssertFalse(value)
      refused.fulfill()
    }
    for (index, url) in urls.enumerated() { reportPlayed("\(index)", url: url, completion: check) }
    reportPlayed("", url: valid, completion: check)
    reportPlayed("bearer", url: valid, authorization: "Bearer token\r\nCookie: x", completion: check)
    reportPlayed("playback", url: valid, playbackId: "grant with spaces", completion: check)
    wait(for: [refused], timeout: 2)
    closeTransport()
    XCTAssertTrue(requests.counts.isEmpty)
  }

  func testPlayedRejectsOtherStatusesAndNetworkFailureWithoutRetry() {
    let requests = FixtureRequests()
    let statuses = [200, 202, 206, 302, 401, 403, 429, 500]
    let targets = (statuses.map(String.init) + ["network"]).map { URL(string: "\(gateway)/\($0)/played")! }
    FixtureProtocol.install(start: { fixture in
      let url = fixture.request.url!
      requests.record(url)
      let chapter = url.deletingLastPathComponent().lastPathComponent
      if let status = Int(chapter) {
        fixture.respond(status: status, headers: [:], chunks: [])
      } else {
        fixture.client?.urlProtocol(fixture, didFailWithError: URLError(.networkConnectionLost))
      }
    })
    let refused = expectation(description: "every unsuccessful response resolves false")
    refused.expectedFulfillmentCount = targets.count
    for (index, target) in targets.enumerated() {
      reportPlayed("\(index)", url: target.absoluteString) { value in
        XCTAssertFalse(value)
        refused.fulfill()
      }
    }
    wait(for: [refused], timeout: 2)
    closeTransport()
    XCTAssertEqual(requests.counts, Dictionary(uniqueKeysWithValues: targets.map { ($0, 1) }))
  }

  func testPlayedRedirectsSendZeroRequestsToSameOriginOrCrossOriginSink() {
    let requests = FixtureRequests()
    let sameSource = URL(string: "\(gateway)/same/played")!
    let sameSink = URL(string: "\(gateway)/sink/played")!
    let crossSource = URL(string: "\(gateway)/cross/played")!
    let crossSink = URL(string: "https://sink.storytime.test/api/replay/sink/played")!
    FixtureProtocol.install(start: { fixture in
      let url = fixture.request.url!
      requests.record(url)
      switch url {
      case sameSource: fixture.redirect(to: sameSink, status: 302)
      case crossSource: fixture.redirect(to: crossSink, status: 307)
      default: fixture.respond(status: 204, headers: [:], chunks: [])
      }
    })

    let refused = expectation(description: "both redirects resolve false")
    refused.expectedFulfillmentCount = 2
    for (index, source) in [sameSource, crossSource].enumerated() {
      reportPlayed("\(index)", url: source.absoluteString) { value in
        XCTAssertFalse(value)
        refused.fulfill()
      }
    }
    wait(for: [refused], timeout: 2)
    closeTransport()
    XCTAssertEqual(requests.counts, [sameSource: 1, crossSource: 1])
    XCTAssertEqual(requests.counts[sameSink, default: 0], 0)
    XCTAssertEqual(requests.counts[crossSink, default: 0], 0)
  }

  func testCancelPlayedRejectsActiveDuplicateAndLeavesThumbnailRunning() {
    let started = expectation(description: "POST started")
    let stopped = expectation(description: "cancel stops POST")
    FixtureProtocol.install(start: { fixture in
      switch fixture.request.url?.path {
      case "/api/replay/held/played": started.fulfill()
      case "/api/replay/other/thumbnail": fixture.respond(chunks: [jpeg])
      case "/api/replay/replacement/played": fixture.respond(status: 204, headers: [:], chunks: [])
      default:
        XCTFail("Duplicate ID reached the URL loading system")
        fixture.respond(status: 204, headers: [:], chunks: [])
      }
    }, stop: { fixture in
      if fixture.request.url?.path == "/api/replay/held/played" { stopped.fulfill() }
    })

    let cancelled = expectation(description: "cancel resolves POST false once")
    reportPlayed("held", url: "\(gateway)/held/played") { value in
      XCTAssertFalse(value)
      cancelled.fulfill()
    }
    wait(for: [started], timeout: 2)
    let duplicate = expectation(description: "duplicate thumbnail ID is refused")
    fetch("held", chapter: "duplicate") { value in
      XCTAssertNil(value)
      duplicate.fulfill()
    }
    let thumbnail = expectation(description: "thumbnail with separate ID succeeds")
    fetch("other", chapter: "other") { value in
      XCTAssertEqual(value, jpeg.base64EncodedString())
      thumbnail.fulfill()
    }
    transport.cancel(id: "held")
    transport.cancel(id: "held")
    wait(for: [cancelled, stopped, duplicate, thumbnail], timeout: 2)

    let replacement = expectation(description: "settled ID can be used again")
    reportPlayed("held", url: "\(gateway)/replacement/played") { value in
      XCTAssertTrue(value)
      replacement.fulfill()
    }
    wait(for: [replacement], timeout: 2)
  }

  func testCloseCancelsActivePlayedAndRefusesNewReports() {
    let requests = FixtureRequests()
    let target = URL(string: "\(gateway)/active/played")!
    let started = expectation(description: "POST started")
    let stopped = expectation(description: "close stops POST")
    FixtureProtocol.install(start: { fixture in
      requests.record(fixture.request.url!)
      if fixture.request.url == target {
        started.fulfill()
      } else {
        fixture.respond(status: 204, headers: [:], chunks: [])
      }
    }, stop: { fixture in
      if fixture.request.url == target { stopped.fulfill() }
    })

    let active = expectation(description: "active report resolves false")
    reportPlayed("active", url: target.absoluteString) { value in
      XCTAssertFalse(value)
      active.fulfill()
    }
    wait(for: [started], timeout: 2)
    transport.close()
    transport.close()
    let refused = expectation(description: "new report resolves false")
    reportPlayed("new", url: "\(gateway)/new/played") { value in
      XCTAssertFalse(value)
      refused.fulfill()
    }
    wait(for: [active, stopped, refused], timeout: 2)
    closeTransport()
    XCTAssertEqual(requests.counts, [target: 1])
  }

  func testIllustrationPostsExactJSONAndReturnsBareWebPWithoutCacheOrCookies() {
    let requests = FixtureRequests()
    FixtureProtocol.install(start: { fixture in
      let request = fixture.request
      requests.record(request.url!)
      XCTAssertEqual(request.url?.absoluteString, illustrationURL)
      XCTAssertEqual(request.httpMethod, "POST")
      XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), bearer)
      XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
      XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "image/webp")
      XCTAssertEqual(request.value(forHTTPHeaderField: "Accept-Encoding"), "identity")
      XCTAssertEqual(request.value(forHTTPHeaderField: "Cache-Control"), "no-store")
      XCTAssertNil(request.value(forHTTPHeaderField: "X-StoryTime-Playback-Id"))
      XCTAssertNil(request.value(forHTTPHeaderField: "Cookie"))
      XCTAssertFalse(request.httpShouldHandleCookies)
      XCTAssertEqual(request.cachePolicy, .reloadIgnoringLocalCacheData)
      let body = fixture.body()
      let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
      XCTAssertEqual(Set(json?.keys.map { $0 } ?? []), Set(["callId", "participantSid", "sceneVersion"]))
      XCTAssertEqual(json?["callId"] as? String, "call_1")
      XCTAssertEqual(json?["participantSid"] as? String, "PA_participant")
      XCTAssertEqual(json?["sceneVersion"] as? Int64, 9_007_199_254_740_991)
      fixture.respond(headers: [
        "Content-Type": "image/webp", "Content-Length": "\(webp.count)",
        "Cache-Control": "public, max-age=600", "Set-Cookie": "fixture=value; Secure; Path=/"
      ], chunks: [Data(webp.prefix(12)), Data(webp.dropFirst(12))], cachePolicy: .allowed)
    })

    for id in ["first", "second"] {
      let done = expectation(description: id)
      fetchIllustration(id, version: "9007199254740991") { value in
        XCTAssertEqual(value, webp.base64EncodedString())
        done.fulfill()
      }
      wait(for: [done], timeout: 2)
    }
    closeTransport()
    XCTAssertEqual(requests.counts, [URL(string: illustrationURL)!: 2])
  }

  func testIllustrationRejectsInvalidInputsBeforeLoading() {
    FixtureProtocol.install(start: { fixture in
      XCTFail("Invalid input reached the URL loading system")
      fixture.respond(headers: ["Content-Type": "image/webp"], chunks: [webp])
    })
    let urls = [
      "http://gateway.storytime.test/api/chapter-illustration",
      "https://user:password@gateway.storytime.test/api/chapter-illustration",
      "https://gateway.storytime.test:0/api/chapter-illustration",
      "https://gateway.storytime.test/api/%63hapter-illustration",
      "https://gateway.storytime.test/api/../api/chapter-illustration",
      "\(gateway)/valid/thumbnail", "\(illustrationURL)?", "\(illustrationURL)#", "\(illustrationURL)/"
    ]
    let callIDs = ["", "call 1", "call.1", String(repeating: "x", count: 257)]
    let sids = ["PA_", "PB_participant", "PA_participant\n", "PA_" + String(repeating: "x", count: 254)]
    let versions = ["", "0", "01", "+1", "-1", "1.0", "1e2", "１", "1\n", "9007199254740992"]
    let refused = expectation(description: "no invalid input loads")
    refused.expectedFulfillmentCount = urls.count + callIDs.count + sids.count + versions.count + 2
    let check: (String?) -> Void = { value in
      XCTAssertNil(value)
      refused.fulfill()
    }
    for (index, url) in urls.enumerated() { fetchIllustration("url-\(index)", url: url, completion: check) }
    for (index, id) in callIDs.enumerated() { fetchIllustration("call-\(index)", callId: id, completion: check) }
    for (index, sid) in sids.enumerated() { fetchIllustration("sid-\(index)", participantSid: sid, completion: check) }
    for (index, version) in versions.enumerated() {
      fetchIllustration("version-\(index)", version: version, completion: check)
    }
    fetchIllustration("", completion: check)
    fetchIllustration("auth", authorization: "Bearer token\r\nCookie: fixture", completion: check)
    wait(for: [refused], timeout: 2)
  }

  func testIllustrationRejectsInvalidResponsesAndNetworkFailure() {
    let headers = ["Content-Type": "image/webp"]
    let replies: [(Int, [String: String], [Data])] = [
      (206, headers, [webp]),
      (403, headers, [webp]),
      (200, [:], [webp]),
      (200, ["Content-Type": "image/jpeg"], [jpeg]),
      (200, ["Content-Type": "image/webp; charset=utf-8"], [webp]),
      (200, ["Content-Type": "image/webp", "Content-Encoding": "gzip"], [webp]),
      (200, ["Content-Type": "image/webp", "Content-Length": "0"], []),
      (200, ["Content-Type": "image/webp", "Content-Length": "4194305"], [webp]),
      (200, ["Content-Type": "image/webp", "Content-Length": "invalid"], [webp]),
      (200, headers, []),
      (200, headers, [jpeg]),
      (200, headers, [Data(webp.dropLast())]),
      (200, ["Content-Type": "image/webp", "Content-Length": "\(webp.count + 1)"], [webp])
    ]
    for (index, reply) in replies.enumerated() {
      FixtureProtocol.install(start: { fixture in
        fixture.respond(status: reply.0, headers: reply.1, chunks: reply.2)
      })
      let refused = expectation(description: "refuses response \(index)")
      fetchIllustration("invalid-\(index)") { value in
        XCTAssertNil(value)
        refused.fulfill()
      }
      wait(for: [refused], timeout: 2)
    }
    FixtureProtocol.install(start: { fixture in
      fixture.client?.urlProtocol(fixture, didFailWithError: URLError(.networkConnectionLost))
    })
    let failed = expectation(description: "network failure resolves nil")
    fetchIllustration("network-failure") { value in
      XCTAssertNil(value)
      failed.fulfill()
    }
    wait(for: [failed], timeout: 2)
  }

  func testIllustrationStopsLengthlessOversizedTransferBeforeEOF() {
    let stopped = expectation(description: "oversized fixture is stopped before EOF")
    FixtureProtocol.install(start: { fixture in
      fixture.respond(headers: ["Content-Type": "image/webp"], chunks: [
        Data(count: ThumbnailTransport.maxIllustrationBytes), Data(count: 1)
      ], finish: false)
    }, stop: { _ in stopped.fulfill() })
    let refused = expectation(description: "oversized stream resolves nil")
    fetchIllustration("oversized") { value in
      XCTAssertNil(value)
      refused.fulfill()
    }
    wait(for: [refused, stopped], timeout: 2)
  }

  func testIllustrationAcceptsCompleteLengthlessWebP() {
    FixtureProtocol.install(start: { fixture in
      fixture.respond(headers: ["Content-Type": "image/webp"], chunks: [webp])
    })
    let done = expectation(description: "lengthless WebP resolves bare base64")
    fetchIllustration("lengthless") { value in
      XCTAssertEqual(value, webp.base64EncodedString())
      done.fulfill()
    }
    wait(for: [done], timeout: 2)
  }

  func testIllustrationDoesNotForwardSameOriginOrCrossOriginRedirects() {
    let target = URL(string: illustrationURL)!
    let requests = FixtureRequests()
    for destination in [
      URL(string: "\(gateway)/redirect/thumbnail")!,
      URL(string: "https://sink.storytime.test/api/chapter-illustration")!
    ] {
      FixtureProtocol.install(start: { fixture in
        requests.record(fixture.request.url!)
        if fixture.request.url == target {
          fixture.redirect(to: destination, status: 307)
        } else {
          fixture.respond(headers: ["Content-Type": "image/webp"], chunks: [webp])
        }
      })
      let refused = expectation(description: "redirect resolves nil")
      fetchIllustration("redirect") { value in
        XCTAssertNil(value)
        refused.fulfill()
      }
      wait(for: [refused], timeout: 2)
    }
    closeTransport()
    XCTAssertEqual(requests.counts, [target: 2])
  }

  func testIllustrationSharesCancellationAndTeardownWithReplay() {
    let started = expectation(description: "two illustration requests reach the body barrier")
    started.expectedFulfillmentCount = 2
    let stopped = expectation(description: "cancel and close stop the active fixtures")
    stopped.expectedFulfillmentCount = 2
    FixtureProtocol.install(start: { fixture in
      if fixture.request.url?.absoluteString == illustrationURL {
        fixture.respond(headers: ["Content-Type": "image/webp"], chunks: [Data(webp.prefix(12))], finish: false)
        started.fulfill()
      } else if fixture.request.url?.path == "/api/replay/other/thumbnail" {
        fixture.respond(chunks: [jpeg])
      } else {
        XCTFail("Duplicate ID reached the URL loading system")
        fixture.respond(chunks: [jpeg])
      }
    }, stop: { fixture in
      if fixture.request.url?.absoluteString == illustrationURL { stopped.fulfill() }
    })

    let cancelled = expectation(description: "cancel resolves nil")
    fetchIllustration("held") { value in
      XCTAssertNil(value)
      cancelled.fulfill()
    }
    let closed = expectation(description: "close resolves nil")
    fetchIllustration("close") { value in
      XCTAssertNil(value)
      closed.fulfill()
    }
    wait(for: [started], timeout: 2)
    let duplicate = expectation(description: "active ID is shared with replay")
    fetch("held", chapter: "duplicate") { value in
      XCTAssertNil(value)
      duplicate.fulfill()
    }
    let concurrent = expectation(description: "separate replay succeeds")
    fetch("other", chapter: "other") { value in
      XCTAssertEqual(value, jpeg.base64EncodedString())
      concurrent.fulfill()
    }
    transport.cancel(id: "held")
    transport.cancel(id: "held")
    wait(for: [cancelled, duplicate, concurrent], timeout: 2)
    transport.close()
    let refused = expectation(description: "post-close request resolves nil")
    fetchIllustration("after-close") { value in
      XCTAssertNil(value)
      refused.fulfill()
    }
    wait(for: [closed, stopped, refused], timeout: 2)
  }

  private func fetchIllustration(
    _ id: String, url: String = illustrationURL, authorization: String = bearer, callId: String = "call_1",
    participantSid: String = "PA_participant", version: String = "1", completion: @escaping (String?) -> Void
  ) {
    transport.queue.async { [transport = transport!] in
      transport.fetchIllustration(
        id: id, url: url, authorization: authorization, callId: callId, participantSid: participantSid,
        sceneVersion: version, completion: completion
      )
    }
  }

  private func reportPlayed(
    _ id: String, url: String, authorization: String = bearer, playbackId: String = playback,
    completion: @escaping (Bool) -> Void
  ) {
    transport.queue.async { [transport = transport!] in
      transport.reportPlayed(id: id, url: url, authorization: authorization, playbackId: playbackId, completion: completion)
    }
  }

  private func fetch(_ id: String, chapter: String, completion: @escaping (String?) -> Void) {
    fetch(id, url: "\(gateway)/\(chapter)/thumbnail", completion: completion)
  }

  private func closeTransport() {
    transport.close()
    wait(for: [sessionInvalidated], timeout: 2)
    transport = nil
  }

  private func fetch(
    _ id: String, url: String, authorization: String = bearer, playbackId: String = playback,
    completion: @escaping (String?) -> Void
  ) {
    transport.queue.async { [transport = transport!] in
      transport.fetch(id: id, url: url, authorization: authorization, playbackId: playbackId, completion: completion)
    }
  }
}

private final class FixtureRequests {
  private let lock = NSLock()
  private var recorded: [URL: Int] = [:]

  var counts: [URL: Int] {
    lock.lock()
    defer { lock.unlock() }
    return recorded
  }

  func record(_ url: URL) {
    lock.lock()
    defer { lock.unlock() }
    recorded[url, default: 0] += 1
  }
}

private final class FixtureProtocol: URLProtocol {
  private static let lock = NSLock()
  private static var startHandler: ((FixtureProtocol) -> Void)?
  private static var stopHandler: ((FixtureProtocol) -> Void)?
  private var stopCurrentLoad: ((FixtureProtocol) -> Void)?

  static func install(start: ((FixtureProtocol) -> Void)? = nil, stop: ((FixtureProtocol) -> Void)? = nil) {
    lock.lock()
    defer { lock.unlock() }
    startHandler = start
    stopHandler = stop
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    Self.lock.lock()
    let handler = Self.startHandler
    stopCurrentLoad = Self.stopHandler
    Self.lock.unlock()
    guard let handler else {
      client?.urlProtocol(self, didFailWithError: URLError(.resourceUnavailable))
      return
    }
    handler(self)
  }

  override func stopLoading() {
    Self.lock.lock()
    let handler = stopCurrentLoad
    stopCurrentLoad = nil
    Self.lock.unlock()
    handler?(self)
  }

  func body() -> Data {
    if let body = request.httpBody { return body }
    guard let stream = request.httpBodyStream else { return Data() }
    stream.open()
    defer { stream.close() }
    var body = Data()
    var buffer = [UInt8](repeating: 0, count: 256)
    while true {
      let count = stream.read(&buffer, maxLength: buffer.count)
      guard count > 0 else { return body }
      body.append(contentsOf: buffer.prefix(count))
    }
  }

  func respond(
    status: Int = 200, headers: [String: String] = ["Content-Type": "image/jpeg"], chunks: [Data],
    finish: Bool = true, cachePolicy: URLCache.StoragePolicy = .notAllowed
  ) {
    let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: cachePolicy)
    for chunk in chunks { client?.urlProtocol(self, didLoad: chunk) }
    if finish { client?.urlProtocolDidFinishLoading(self) }
  }

  func redirect(to destination: URL, status: Int) {
    var next = request
    next.url = destination
    let response = HTTPURLResponse(
      url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Location": destination.absoluteString]
    )!
    client?.urlProtocol(self, wasRedirectedTo: next, redirectResponse: response)
  }
}
