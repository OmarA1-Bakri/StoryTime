package expo.modules.storytimethumbnail

import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.Callback
import okhttp3.ConnectionPool
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response
import okio.BufferedSink

internal const val MAX_THUMBNAIL_BYTES = 262_144L
internal const val MAX_ILLUSTRATION_BYTES = 4_194_304L

internal class ThumbnailTransport(clientBuilder: OkHttpClient.Builder = OkHttpClient.Builder()) {
  private val client = clientBuilder
    .followRedirects(false)
    .followSslRedirects(false)
    .retryOnConnectionFailure(false)
    .cookieJar(CookieJar.NO_COOKIES)
    .cache(null)
    // OkHttp can release a connection at Content-Length before the HTTP/2 END_STREAM.
    // Immediate eviction can reset the final bounded read. Keep one idle socket until eviction.
    .connectionPool(ConnectionPool(1, 1, TimeUnit.SECONDS))
    .callTimeout(8, TimeUnit.SECONDS)
    .build()

  private val lock = Any()
  private val active = mutableMapOf<String, Call>()
  private var closed = false

  fun fetch(id: String, url: String, authorization: String, playbackId: String, complete: (ByteArray?) -> Unit) {
    val request = replayUrl(url, authorization, playbackId, thumbnailPath)?.let {
      replayRequest(it, authorization, playbackId)
        .header("Accept", "image/jpeg")
        .header("Accept-Encoding", "identity")
        .header("Cache-Control", "no-store")
        .build()
    }
    enqueue(id, request, null, ::readThumbnail, complete)
  }

  fun reportPlayed(id: String, url: String, authorization: String, playbackId: String, complete: (Boolean) -> Unit) {
    val request = replayUrl(url, authorization, playbackId, playedPath)?.let {
      replayRequest(it, authorization, playbackId).post(emptyReportBody).build()
    }
    enqueue(id, request, false, { it.code == 204 && it.priorResponse == null }, complete)
  }

  fun fetchIllustration(
    id: String,
    url: String,
    authorization: String,
    callId: String,
    participantSid: String,
    sceneVersion: String,
    complete: (ByteArray?) -> Unit,
  ) {
    val request = illustrationRequest(url, authorization, callId, participantSid, sceneVersion)
    enqueue(id, request, null, ::readIllustration, complete)
  }

  private fun <T> enqueue(
    id: String,
    request: Request?,
    failure: T,
    read: (Response) -> T,
    complete: (T) -> Unit,
  ) {
    if (request == null || id.length !in 1..256) {
      complete(failure)
      return
    }

    val call = synchronized(lock) {
      if (closed || active.containsKey(id)) {
        null
      } else {
        client.newCall(request).also { active[id] = it }
      }
    }
    if (call == null) {
      complete(failure)
      return
    }

    fun finish(result: T) {
      val current = synchronized(lock) {
        if (active[id] !== call) false else {
          active.remove(id)
          true
        }
      }
      complete(if (current && !call.isCanceled()) result else failure)
    }

    call.enqueue(object : Callback {
      override fun onFailure(call: Call, e: IOException) {
        finish(failure)
      }

      override fun onResponse(call: Call, response: Response) {
        val result = try {
          response.use(read)
        } catch (_: IOException) {
          failure
        }
        finish(result)
      }
    })
  }

  fun cancel(id: String) {
    synchronized(lock) { active.remove(id) }?.cancel()
  }

  fun close() {
    val calls = synchronized(lock) {
      closed = true
      active.values.toList().also { active.clear() }
    }
    calls.forEach { it.cancel() }
    client.dispatcher.executorService.shutdown()
    client.connectionPool.evictAll()
  }
}

private val thumbnailPath = Regex("/api/replay/[A-Za-z0-9_-]{1,256}/thumbnail")
private val playedPath = Regex("/api/replay/[A-Za-z0-9_-]{1,256}/played")
private val bearer = Regex("Bearer [A-Za-z0-9_.-]{1,8192}")
private val opaqueId = Regex("[A-Za-z0-9_-]{1,256}")
private val participantSidPattern = Regex("PA_[A-Za-z0-9_-]{1,253}")
private val sceneVersionPattern = Regex("[1-9][0-9]{0,15}")
private const val maxSafeSceneVersion = 9_007_199_254_740_991L
private const val illustrationPath = "/api/chapter-illustration"
private val jsonMediaType = "application/json".toMediaType()

// A one-shot body also blocks HTTP follow-ups such as 503 with Retry-After: 0.
private val emptyReportBody = object : RequestBody() {
  override fun contentType() = null
  override fun contentLength() = 0L
  override fun isOneShot() = true
  override fun writeTo(sink: BufferedSink) = Unit
}

private fun replayUrl(rawUrl: String, authorization: String, playbackId: String, path: Regex): HttpUrl? {
  if (!opaqueId.matches(playbackId)) return null
  return privateUrl(rawUrl, authorization)?.takeIf { path.matches(it.encodedPath) }
}

private fun privateUrl(rawUrl: String, authorization: String): HttpUrl? {
  if (rawUrl.length > 2_048 || !bearer.matches(authorization)) return null
  val url = rawUrl.toHttpUrlOrNull() ?: return null
  // Reject input OkHttp would normalize before sending the credentials.
  if (!url.isHttps || url.toString() != rawUrl ||
    url.encodedUsername.isNotEmpty() || url.encodedPassword.isNotEmpty() ||
    url.encodedQuery != null || url.encodedFragment != null
  ) return null
  return url
}

private fun replayRequest(url: HttpUrl, authorization: String, playbackId: String) =
  Request.Builder()
    .url(url)
    .header("Authorization", authorization)
    .header("x-storytime-playback-id", playbackId)

private fun illustrationRequest(
  rawUrl: String,
  authorization: String,
  callId: String,
  participantSid: String,
  sceneVersion: String,
): Request? {
  if (!opaqueId.matches(callId) || !participantSidPattern.matches(participantSid) ||
    !sceneVersionPattern.matches(sceneVersion)
  ) return null
  val version = sceneVersion.toLongOrNull()?.takeIf { it <= maxSafeSceneVersion } ?: return null
  // The Expo caller constructs the URL from its trusted web configuration.
  val url = privateUrl(rawUrl, authorization)?.takeIf { it.encodedPath == illustrationPath } ?: return null

  // Both IDs use restricted ASCII alphabets, so no JSON string escapes are needed.
  val payload = """{"callId":"$callId","participantSid":"$participantSid","sceneVersion":$version}"""
    .encodeToByteArray()
  val body = object : RequestBody() {
    override fun contentType() = jsonMediaType
    override fun contentLength() = payload.size.toLong()
    override fun isOneShot() = true
    override fun writeTo(sink: BufferedSink) {
      sink.write(payload)
    }
  }
  return Request.Builder()
    .url(url)
    .header("Authorization", authorization)
    .header("Accept", "image/webp")
    .header("Accept-Encoding", "identity")
    .header("Cache-Control", "no-store")
    .post(body)
    .build()
}

private fun readThumbnail(response: Response): ByteArray? =
  readImage(response, "image/jpeg", MAX_THUMBNAIL_BYTES)

private fun readIllustration(response: Response): ByteArray? {
  val bytes = readImage(response, "image/webp", MAX_ILLUSTRATION_BYTES) ?: return null
  // The RIFF size catches incomplete WebP payloads even when HTTP has no declared length.
  if (bytes.size < 12 || String(bytes, 0, 4, Charsets.US_ASCII) != "RIFF" ||
    String(bytes, 8, 4, Charsets.US_ASCII) != "WEBP"
  ) return null
  val riffSize = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).getInt(4)
  return bytes.takeIf { riffSize == it.size - 8 }
}

private fun readImage(response: Response, contentType: String, maxBytes: Long): ByteArray? {
  if (response.code != 200 || response.priorResponse != null ||
    response.headers.values("Content-Type") != listOf(contentType) ||
    response.headers.values("Content-Encoding").let { it.isNotEmpty() && it != listOf("identity") }
  ) return null

  val body = response.body ?: return null
  val declaredLength = body.contentLength()
  if (declaredLength == 0L || declaredLength > maxBytes) return null
  val source = body.source()
  if (source.request(maxBytes + 1)) return null
  val length = source.buffer.size
  if (length == 0L || (declaredLength >= 0L && length != declaredLength)) return null
  return source.readByteArray(length)
}
