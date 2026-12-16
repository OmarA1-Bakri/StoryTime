package expo.modules.storytimethumbnail

import android.util.Base64
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.launch

class StoryTimeThumbnailModule : Module() {
  private val transport = ThumbnailTransport()

  override fun definition() = ModuleDefinition {
    Name("StoryTimeThumbnail")

    AsyncFunction("fetchThumbnail") { id: String, url: String, authorization: String, playbackId: String, promise: Promise ->
      transport.fetch(id, url, authorization, playbackId) { bytes ->
        promise.resolve(bytes?.let { Base64.encodeToString(it, Base64.NO_WRAP) })
      }
    }

    AsyncFunction("reportPlayed") { id: String, url: String, authorization: String, playbackId: String, promise: Promise ->
      transport.reportPlayed(id, url, authorization, playbackId) { reported ->
        promise.resolve(reported)
      }
    }

    AsyncFunction("fetchIllustration") {
        id: String, url: String, authorization: String, callId: String, participantSid: String,
        sceneVersion: String, promise: Promise ->
      transport.fetchIllustration(id, url, authorization, callId, participantSid, sceneVersion) { bytes ->
        promise.resolve(bytes?.let { Base64.encodeToString(it, Base64.NO_WRAP) })
      }
    }

    Function("cancel") { id: String ->
      // Use the same Expo queue as the async functions so a cancel cannot overtake them.
      appContext.modulesQueue.launch { transport.cancel(id) }
      Unit
    }

    OnDestroy {
      transport.close()
    }
  }
}
