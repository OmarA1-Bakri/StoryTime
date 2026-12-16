import ExpoModulesCore

public final class StoryTimeThumbnailModule: Module {
  private let transport = ThumbnailTransport()

  public func definition() -> ModuleDefinition {
    Name("StoryTimeThumbnail")

    AsyncFunction("fetchThumbnail") { [transport] (
      id: String, url: String, authorization: String, playbackId: String, promise: Promise
    ) in
      transport.fetch(id: id, url: url, authorization: authorization, playbackId: playbackId) {
        promise.resolve($0)
      }
    }.runOnQueue(transport.queue)

    AsyncFunction("reportPlayed") { [transport] (
      id: String, url: String, authorization: String, playbackId: String, promise: Promise
    ) in
      transport.reportPlayed(id: id, url: url, authorization: authorization, playbackId: playbackId) {
        promise.resolve($0)
      }
    }.runOnQueue(transport.queue)

    AsyncFunction("fetchIllustration") { [transport] (
      id: String, url: String, authorization: String, callId: String, participantSid: String, sceneVersion: String,
      promise: Promise
    ) in
      transport.fetchIllustration(
        id: id, url: url, authorization: authorization, callId: callId, participantSid: participantSid,
        sceneVersion: sceneVersion
      ) {
        promise.resolve($0)
      }
    }.runOnQueue(transport.queue)

    Function("cancel") { [transport] (id: String) in
      // Expo enqueues the request before the next JS call can enqueue cancel.
      transport.cancel(id: id)
    }

    OnDestroy { [transport] in
      transport.close()
    }

    OnAppContextDestroys { [transport] in
      transport.close()
    }
  }
}
