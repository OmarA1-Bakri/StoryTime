import Dispatch
import Foundation

final class ThumbnailTransport: @unchecked Sendable {
  static let maxBytes = 262_144
  static let maxIllustrationBytes = 4_194_304

  // Expo calls and URLSession delegate callbacks share this serial queue.
  let queue: DispatchQueue
  private let delegate: ThumbnailSessionDelegate
  private let session: URLSession

  init(protocolClasses: [AnyClass]? = nil, onInvalidation: (() -> Void)? = nil) {
    let queue = DispatchQueue(label: "StoryTimeThumbnail")
    let delegate = ThumbnailSessionDelegate(onInvalidation: onInvalidation)
    let configuration = URLSessionConfiguration.ephemeral
    configuration.urlCache = nil
    configuration.httpCookieStorage = nil
    configuration.httpShouldSetCookies = false
    configuration.urlCredentialStorage = nil
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    configuration.timeoutIntervalForRequest = 8
    configuration.timeoutIntervalForResource = 8
    if let protocolClasses {
      configuration.protocolClasses = protocolClasses
    }

    let delegateQueue = OperationQueue()
    delegateQueue.maxConcurrentOperationCount = 1
    delegateQueue.underlyingQueue = queue
    self.queue = queue
    self.delegate = delegate
    session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: delegateQueue)
  }

  deinit {
    session.invalidateAndCancel()
  }

  func fetch(
    id: String, url: String, authorization: String, playbackId: String, completion: @escaping (String?) -> Void
  ) {
    start(
      id: id, request: Self.replayRequest(url: url, authorization: authorization, playbackId: playbackId, endpoint: .thumbnail),
      completion: .image(.jpeg, completion)
    )
  }

  func reportPlayed(
    id: String, url: String, authorization: String, playbackId: String, completion: @escaping (Bool) -> Void
  ) {
    start(
      id: id, request: Self.replayRequest(url: url, authorization: authorization, playbackId: playbackId, endpoint: .played),
      completion: .played(completion)
    )
  }

  func fetchIllustration(
    id: String, url: String, authorization: String, callId: String, participantSid: String, sceneVersion: String,
    completion: @escaping (String?) -> Void
  ) {
    start(
      id: id,
      request: Self.illustrationRequest(
        url: url, authorization: authorization, callId: callId, participantSid: participantSid, sceneVersion: sceneVersion
      ),
      completion: .image(.webp, completion)
    )
  }

  private func start(id: String, request: URLRequest?, completion: PrivateTransfer.Completion) {
    dispatchPrecondition(condition: .onQueue(queue))
    guard !delegate.closed, !id.isEmpty, delegate.tasksByID[id] == nil, let request
    else {
      completion.resolve()
      return
    }

    let task = session.dataTask(with: request)
    delegate.tasksByID[id] = task
    delegate.transfers[task.taskIdentifier] = PrivateTransfer(id: id, completion: completion)
    task.resume()
  }

  func cancel(id: String) {
    queue.async { [self] in
      if let task = delegate.tasksByID[id] {
        delegate.finish(task)
      }
    }
  }

  func close() {
    queue.async { [self] in
      guard !delegate.closed else { return }
      delegate.closed = true
      for task in Array(delegate.tasksByID.values) {
        delegate.finish(task)
      }
      session.invalidateAndCancel()
    }
  }

  private enum ReplayEndpoint: String {
    case thumbnail, played
  }

  private static func replayRequest(
    url: String, authorization: String, playbackId: String, endpoint: ReplayEndpoint
  ) -> URLRequest? {
    guard url.utf8.count <= 2_048,
      url.range(
        of: #"\Ahttps://(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:.]+\])(?::[0-9]{1,5})?/api/replay/[a-zA-Z0-9_-]{1,256}/\#(endpoint.rawValue)\z"#,
        options: .regularExpression
      ) != nil,
      let components = URLComponents(string: url), let host = components.host, !host.isEmpty,
      components.port.map({ (1...65_535).contains($0) }) ?? true,
      let target = components.url, target.absoluteString == url,
      authorization.utf8.count <= 8_199,
      authorization.range(of: #"\ABearer [a-zA-Z0-9_.-]{1,8192}\z"#, options: .regularExpression) != nil,
      playbackId.utf8.count <= 256,
      playbackId.range(of: #"\A[a-zA-Z0-9_-]{1,256}\z"#, options: .regularExpression) != nil
    else { return nil }

    var request = URLRequest(url: target, cachePolicy: .reloadIgnoringLocalCacheData)
    request.httpMethod = endpoint == .played ? "POST" : "GET"
    request.httpShouldHandleCookies = false
    request.setValue(authorization, forHTTPHeaderField: "Authorization")
    request.setValue(playbackId, forHTTPHeaderField: "X-StoryTime-Playback-Id")
    if endpoint == .thumbnail {
      request.setValue("image/jpeg", forHTTPHeaderField: "Accept")
      request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
      request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
    }
    return request
  }

  private struct IllustrationBody: Encodable {
    let callId: String
    let participantSid: String
    let sceneVersion: Int64
  }

  private static func illustrationRequest(
    url: String, authorization: String, callId: String, participantSid: String, sceneVersion: String
  ) -> URLRequest? {
    // Expo supplies the origin from its trusted app configuration.
    guard url.utf8.count <= 2_048,
      url.range(
        of: #"\Ahttps://(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:.]+\])(?::[0-9]{1,5})?/api/chapter-illustration\z"#,
        options: .regularExpression
      ) != nil,
      let components = URLComponents(string: url), let host = components.host, !host.isEmpty,
      components.port.map({ (1...65_535).contains($0) }) ?? true,
      let target = components.url, target.absoluteString == url,
      authorization.utf8.count <= 8_199,
      authorization.range(of: #"\ABearer [a-zA-Z0-9_.-]{1,8192}\z"#, options: .regularExpression) != nil,
      callId.utf8.count <= 256,
      callId.range(of: #"\A[a-zA-Z0-9_-]{1,256}\z"#, options: .regularExpression) != nil,
      participantSid.utf8.count <= 256,
      participantSid.range(of: #"\APA_[a-zA-Z0-9_-]{1,253}\z"#, options: .regularExpression) != nil,
      sceneVersion.utf8.count <= 16,
      sceneVersion.range(of: #"\A[1-9][0-9]{0,15}\z"#, options: .regularExpression) != nil,
      let version = Int64(sceneVersion), version <= 9_007_199_254_740_991,
      let body = try? JSONEncoder().encode(IllustrationBody(callId: callId, participantSid: participantSid, sceneVersion: version))
    else { return nil }

    var request = URLRequest(url: target, cachePolicy: .reloadIgnoringLocalCacheData)
    request.httpMethod = "POST"
    request.httpShouldHandleCookies = false
    request.setValue(authorization, forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue("image/webp", forHTTPHeaderField: "Accept")
    request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
    request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
    request.httpBody = body
    return request
  }
}

private final class PrivateTransfer {
  enum ImageFormat: String {
    case jpeg = "image/jpeg"
    case webp = "image/webp"

    var maxBytes: Int {
      self == .webp ? ThumbnailTransport.maxIllustrationBytes : ThumbnailTransport.maxBytes
    }

    func acceptsBody(_ bytes: Data) -> Bool {
      guard self == .webp else { return true }
      // RIFF's little-endian size excludes the first eight bytes. Check it even for a lengthless response.
      guard bytes.count >= 12, bytes.prefix(4).elementsEqual("RIFF".utf8),
        bytes.dropFirst(8).prefix(4).elementsEqual("WEBP".utf8)
      else { return false }
      let size = UInt32(bytes[4]) | UInt32(bytes[5]) << 8 | UInt32(bytes[6]) << 16 | UInt32(bytes[7]) << 24
      return Int(size) == bytes.count - 8
    }
  }

  enum Completion {
    case image(ImageFormat, (String?) -> Void)
    case played((Bool) -> Void)

    var imageFormat: ImageFormat? {
      if case .image(let format, _) = self { return format }
      return nil
    }

    func resolve(image: String? = nil, played: Bool = false) {
      switch self {
      case .image(_, let complete): complete(image)
      case .played(let complete): complete(played)
      }
    }
  }

  let id: String
  let completion: Completion
  var expectedLength: Int64?
  var bytes = Data()
  var receivedNoContent = false

  init(id: String, completion: Completion) {
    self.id = id
    self.completion = completion
  }
}

private final class ThumbnailSessionDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  private let onInvalidation: (() -> Void)?
  var closed = false
  var tasksByID: [String: URLSessionDataTask] = [:]
  var transfers: [Int: PrivateTransfer] = [:]

  init(onInvalidation: (() -> Void)?) {
    self.onInvalidation = onInvalidation
  }

  func urlSession(_ session: URLSession, didBecomeInvalidWithError error: Error?) {
    onInvalidation?()
  }

  func finish(_ task: URLSessionTask, image: String? = nil, played: Bool = false) {
    guard let transfer = transfers.removeValue(forKey: task.taskIdentifier) else { return }
    tasksByID.removeValue(forKey: transfer.id)
    if image == nil && !played {
      task.cancel()
    }
    transfer.completion.resolve(image: image, played: played)
  }

  func urlSession(
    _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
    finish(task)
  }

  func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    guard let transfer = transfers[dataTask.taskIdentifier],
      let http = response as? HTTPURLResponse, http.url == dataTask.originalRequest?.url
    else {
      completionHandler(.cancel)
      finish(dataTask)
      return
    }

    if case .played = transfer.completion {
      transfer.receivedNoContent = http.statusCode == 204
      completionHandler(transfer.receivedNoContent ? .allow : .cancel)
      if !transfer.receivedNoContent { finish(dataTask) }
      return
    }

    let length = response.expectedContentLength
    guard let format = transfer.completion.imageFormat, http.statusCode == 200,
      http.value(forHTTPHeaderField: "Content-Type") == format.rawValue,
      (http.value(forHTTPHeaderField: "Content-Encoding") ?? "identity") == "identity",
      length == -1 || (length >= 1 && length <= Int64(format.maxBytes))
    else {
      completionHandler(.cancel)
      finish(dataTask)
      return
    }

    if format == .webp, let advertisedLength = http.value(forHTTPHeaderField: "Content-Length"),
      length < 1 || Int64(advertisedLength) != length
    {
      completionHandler(.cancel)
      finish(dataTask)
      return
    }

    transfer.expectedLength = length
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard let transfer = transfers[dataTask.taskIdentifier] else { return }
    guard let format = transfer.completion.imageFormat, transfer.expectedLength != nil,
      data.count <= format.maxBytes - transfer.bytes.count
    else {
      finish(dataTask)
      return
    }
    transfer.bytes.append(data)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let transfer = transfers[task.taskIdentifier], error == nil else {
      finish(task)
      return
    }

    if case .played = transfer.completion {
      finish(task, played: transfer.receivedNoContent)
      return
    }

    guard let format = transfer.completion.imageFormat,
      let length = transfer.expectedLength, !transfer.bytes.isEmpty,
      length == -1 || length == Int64(transfer.bytes.count),
      format.acceptsBody(transfer.bytes)
    else {
      finish(task)
      return
    }

    finish(task, image: transfer.bytes.base64EncodedString())
  }
}
