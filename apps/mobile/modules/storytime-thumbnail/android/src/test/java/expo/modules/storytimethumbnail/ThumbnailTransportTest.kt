package expo.modules.storytimethumbnail

import java.net.InetAddress
import java.net.Proxy
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Base64
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ThumbnailTransportTest {
  private val certificate = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
  private val serverTls = HandshakeCertificates.Builder().heldCertificate(certificate).build()
  private val clientTls = HandshakeCertificates.Builder().addTrustedCertificate(certificate.certificate).build()
  private val origin = tlsServer()
  private val protocols = ConcurrentLinkedQueue<Protocol>()
  private val transport = ThumbnailTransport(
    OkHttpClient.Builder().sslSocketFactory(clientTls.sslSocketFactory(), clientTls.trustManager)
      .proxy(Proxy.NO_PROXY)
      // Cancellation can postpone a failed route. Only advertise the address we listen on.
      .dns(object : Dns {
        override fun lookup(hostname: String): List<InetAddress> {
          check(hostname == "localhost")
          return listOf(loopback)
        }
      })
      .addNetworkInterceptor { chain ->
        protocols.add(checkNotNull(chain.connection()).protocol())
        chain.proceed(chain.request())
      },
  )
  // Bytes from the original JDK ImageIO 1×1 TYPE_INT_RGB JPEG fixture.
  private val jpeg = Base64.getDecoder().decode(
    "/9j/4AAQSkZJRgABAgAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcp" +
    "LDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIy" +
    "MjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAA" +
    "AgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6" +
    "Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXG" +
    "x8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREA" +
    "AgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5" +
    "OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPE" +
    "xcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD5/ooooA//2Q==",
  )

  @After
  fun close() {
    transport.close()
    origin.close()
  }

  @Test
  fun acceptsJpegAndDoesNotKeepCookiesOrReuseCachedResponse() {
    origin.enqueue(image().setHeader("Set-Cookie", "synthetic=1").setHeader("Cache-Control", "max-age=600"))
    origin.enqueue(image())

    repeat(2) {
      assertArrayEquals(jpeg, fetch().await())
      val request = checkNotNull(origin.takeRequest(5, TimeUnit.SECONDS))
      assertEquals("GET", request.method)
      assertEquals(path, request.path)
      assertEquals(authorization, request.getHeader("Authorization"))
      assertEquals(playbackId, request.getHeader("x-storytime-playback-id"))
      assertEquals("no-store", request.getHeader("Cache-Control"))
      assertNull(request.getHeader("Cookie"))
    }
    assertEquals(2, origin.requestCount)
  }

  @Test
  fun reportsWithEmptyPostAndDoesNotReuseCookiesOrResponses() {
    origin.enqueue(noContent().setHeader("Set-Cookie", "synthetic=1").setHeader("Cache-Control", "max-age=600"))
    origin.enqueue(noContent())

    repeat(2) {
      assertTrue(report().await())
      val request = checkNotNull(origin.takeRequest(5, TimeUnit.SECONDS))
      assertEquals("POST", request.method)
      assertEquals(playedPath, request.path)
      assertEquals(0L, request.bodySize)
      assertEquals(listOf(authorization), request.headers.values("Authorization"))
      assertEquals(listOf(playbackId), request.headers.values("x-storytime-playback-id"))
      assertNull(request.getHeader("Cookie"))
      assertNull(request.getHeader("Content-Type"))
      assertNull(request.getHeader("Accept"))
    }
    assertEquals(2, origin.requestCount)
  }

  @Test
  fun rejectsInvalidReportInputsWithoutContactingOrigin() {
    val url = origin.loopbackUrl(playedPath)
    for (invalid in listOf(
      "not-a-url",
      url.replace("https://", "http://"),
      url.replace("https://", "https://user@"),
      url.replace("https://", "https://@"),
      url.replace("/chapter_7/", "/%63hapter_7/"),
      url.replace("/chapter_7/", "/other/../chapter_7/"),
      url.replace("/chapter_7/", "//"),
      url.replace("/played", "/thumbnail"),
      "$url/",
      "$url?extra=1",
      "$url?",
      "$url#extra",
      "$url#",
      " $url",
    )) {
      assertFalse(report(url = invalid).await())
    }
    assertFalse(report(id = "").await())
    assertFalse(report(id = "x".repeat(257)).await())
    assertFalse(report(bearer = "Bearer synthetic\r\nCookie: synthetic=1").await())
    assertFalse(report(grant = "synthetic id").await())
    assertEquals(0, origin.requestCount)
  }

  @Test
  fun rejectsNon204AndDoesNotRetryOnServerOrConnectionFailure() {
    for (status in listOf(200, 202, 206, 401, 403, 404, 429, 500, 503)) {
      origin.enqueue(MockResponse().setResponseCode(status).setHeader("Retry-After", "0"))
      assertFalse(report().await())
    }
    origin.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
    assertFalse(report().await())
    assertEquals(10, origin.requestCount)
  }

  @Test
  fun refusesSameOriginCrossOriginAndDowngradeReportRedirects() {
    tlsServer().use { httpsSink ->
      MockWebServer().use { httpSink ->
        httpSink.start(loopback, 0)
        val locations = listOf("/sink", httpsSink.loopbackUrl("/sink"), httpSink.loopbackUrl("/sink"))
        for (location in locations) {
          for (status in redirectStatuses) {
            // Queue sink replies so a forwarding regression can be observed immediately.
            httpsSink.enqueue(noContent())
            httpSink.enqueue(noContent())
            origin.enqueue(redirect(status, location))
            assertFalse(report().await())
            assertEquals(playedPath, origin.takeRequest(5, TimeUnit.SECONDS)?.path)
          }
        }
        assertEquals(0, httpsSink.requestCount)
        assertEquals(0, httpSink.requestCount)
        assertEquals(locations.size * redirectStatuses.size, origin.requestCount)
      }
    }
  }

  @Test
  fun cancelsReportsByIdWithoutCancellingThumbnailAndRejectsWorkAfterClose() {
    val arrived = CountDownLatch(1)
    val release = CountDownLatch(1)
    origin.dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest): MockResponse {
        if (request.path == playedPath) {
          arrived.countDown()
          check(release.await(10, TimeUnit.SECONDS))
          return noContent()
        }
        if (request.path == path) return image()
        return noContent()
      }
    }

    try {
      val original = report()
      assertTrue(arrived.await(5, TimeUnit.SECONDS))
      assertFalse(report().await())
      assertNull(fetch(id = "report").await())
      transport.cancel("report")
      val replacement = report(url = origin.loopbackUrl("/api/replay/other/played"))
      assertFalse(original.await())
      assertArrayEquals(jpeg, fetch().await())
      assertTrue(replacement.await())
      assertEquals(3, origin.requestCount)
    } finally {
      release.countDown()
    }

    val closingArrived = CountDownLatch(1)
    val closingRelease = CountDownLatch(1)
    origin.dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest): MockResponse {
        closingArrived.countDown()
        check(closingRelease.await(10, TimeUnit.SECONDS))
        return noContent()
      }
    }
    try {
      val closing = report()
      assertTrue(closingArrived.await(5, TimeUnit.SECONDS))
      transport.close()
      assertFalse(closing.await())
      assertFalse(report().await())
      assertEquals(4, origin.requestCount)
    } finally {
      closingRelease.countDown()
    }
  }

  @Test
  fun refusesRelativeSameOriginRedirects() {
    for (status in redirectStatuses) {
      origin.enqueue(redirect(status, "/sink"))
      assertNull(fetch().await())
    }
    assertEquals(redirectStatuses.size, origin.requestCount)
    repeat(redirectStatuses.size) {
      assertEquals(path, origin.takeRequest(5, TimeUnit.SECONDS)?.path)
    }
  }

  @Test
  fun refusesCrossOriginAndDowngradeRedirectsBeforeContactingSinks() {
    tlsServer().use { httpsSink ->
      MockWebServer().use { httpSink ->
        for (sink in listOf(httpsSink, httpSink)) {
          // A regression that forwards the request gets an immediate response and a counted hit.
          for (status in redirectStatuses) {
            sink.enqueue(image())
            origin.enqueue(redirect(status, sink.loopbackUrl("/sink")))
            assertNull(fetch().await())
          }
          assertEquals(0, sink.requestCount)
        }
      }
    }
    assertEquals(2 * redirectStatuses.size, origin.requestCount)
  }

  @Test
  fun rejectsWrongMimeStatusAndEmptyBodies() {
    for (response in listOf(
      image().setHeader("Content-Type", "image/png"),
      image().setHeader("Content-Type", "image/jpeg; charset=utf-8"),
      image().addHeader("Content-Type", "image/png"),
      image().setHeader("Content-Encoding", "gzip"),
      image().setResponseCode(206),
      image(ByteArray(0)),
    )) {
      origin.enqueue(response)
      assertNull(fetch().await())
    }
    assertEquals(6, origin.requestCount)
  }

  @Test
  fun enforcesBothDeclaredAndStreamedBounds() {
    checkBounds(Protocol.HTTP_1_1)
  }

  @Test
  fun enforcesHttp2DeclaredAndStreamedBounds() {
    checkBounds(Protocol.HTTP_2)
  }

  private fun checkBounds(protocol: Protocol) {
    if (protocol == Protocol.HTTP_1_1) origin.protocols = listOf(protocol)
    // HTTP/2 ends DATA with END_STREAM. Chunk markers would become payload bytes.
    fun streamed(bytes: ByteArray, chunk: Int) = when (protocol) {
      Protocol.HTTP_1_1 -> image().setChunkedBody(Buffer().write(bytes), chunk)
      Protocol.HTTP_2 -> image(bytes).removeHeader("Content-Length")
      else -> error("Unsupported protocol")
    }
    val max = MAX_THUMBNAIL_BYTES.toInt()
    val oversized = ByteArray(max + 1)
    origin.enqueue(image(oversized))
    origin.enqueue(streamed(oversized, 8_192))
    origin.enqueue(streamed(jpeg, 32))

    assertNull(fetch().await())
    assertNull(fetch().await())
    assertArrayEquals(jpeg, fetch().await())
    assertEquals(3, origin.requestCount)
    for (bytes in listOf(ByteArray(0), ByteArray(1), ByteArray(max))) {
      for (response in listOf(image(bytes), streamed(bytes, 8_192))) {
        origin.enqueue(response)
        if (bytes.isEmpty()) assertNull(fetch().await()) else assertArrayEquals(bytes, fetch().await())
      }
    }
    assertEquals(9, origin.requestCount)
    assertEquals(List(9) { protocol }, protocols.toList())
  }

  @Test
  fun rejectsNoncanonicalUrlsAndUnsafeHeadersBeforeRequesting() {
    val url = origin.loopbackUrl(path)
    for (invalid in listOf(
      url.replace("https://", "http://"),
      url.replace("https://", "https://user@"),
      url.replace("https://", "https://@"),
      url.replace("/chapter_7/", "/%63hapter_7/"),
      url.replace("/chapter_7/", "/../chapter_7/"),
      url.replace("/thumbnail", "/video"),
      "$url/",
      "$url?",
      "$url#",
      " $url",
    )) {
      assertNull(fetch(url = invalid).await())
    }
    assertNull(fetch(bearer = "Bearer synthetic\r\nCookie: synthetic=1").await())
    assertNull(fetch(grant = "synthetic id").await())
    assertEquals(0, origin.requestCount)
  }

  @Test
  fun postsStrictIllustrationJsonAndDoesNotKeepCookiesOrCacheResponses() {
    val versions = listOf("1", "9007199254740991")
    for (version in versions) {
      origin.enqueue(webp().setHeader("Set-Cookie", "synthetic=1").setHeader("Cache-Control", "max-age=600"))
      assertArrayEquals(webpBytes, illustration(version = version).await())
      val request = checkNotNull(origin.takeRequest(5, TimeUnit.SECONDS))
      assertEquals("POST", request.method)
      assertEquals(illustrationPath, request.path)
      assertEquals(listOf(authorization), request.headers.values("Authorization"))
      assertEquals("application/json", request.getHeader("Content-Type"))
      assertEquals("image/webp", request.getHeader("Accept"))
      assertEquals("identity", request.getHeader("Accept-Encoding"))
      assertEquals("no-store", request.getHeader("Cache-Control"))
      assertNull(request.getHeader("Cookie"))
      assertNull(request.getHeader("x-storytime-playback-id"))
      assertEquals(
        """{"callId":"call_7","participantSid":"PA_synthetic-1","sceneVersion":$version}""",
        request.body.readUtf8(),
      )
    }
    assertEquals(2, origin.requestCount)
  }

  @Test
  fun rejectsInvalidIllustrationInputsBeforeContactingOrigin() {
    val url = origin.loopbackUrl(illustrationPath)
    for (invalid in listOf(
      "not-a-url",
      url.replace("https://", "http://"),
      url.replace("https://", "https://user:password@"),
      url.replace("https://", "https://@"),
      url.replace("/api/", "/%61pi/"),
      url.replace("/api/", "/other/../api/"),
      origin.loopbackUrl(path),
      "$url/",
      "$url?extra=1",
      "$url#extra",
      " $url",
    )) assertNull(illustration(url = invalid).await())

    for (invalid in listOf("", "bad call", "a\"b", "x".repeat(257))) {
      assertNull(illustration(callId = invalid).await())
    }
    for (invalid in listOf("", "PA_", "pa_valid", "PA_é", "PA_a/b", "PA_" + "x".repeat(254))) {
      assertNull(illustration(participant = invalid).await())
    }
    for (invalid in listOf("", "0", "01", "-1", "+1", " 1", "1.0", "1e0", "１", "9007199254740992", "12345678901234567")) {
      assertNull(illustration(version = invalid).await())
    }
    assertNull(illustration(id = "").await())
    assertNull(illustration(id = "x".repeat(257)).await())
    assertNull(illustration(bearer = "Bearer synthetic\r\nCookie: synthetic=1").await())
    assertEquals(0, origin.requestCount)
  }

  @Test
  fun refusesIllustrationRedirectsWithoutContactingDestinations() {
    tlsServer().use { httpsSink ->
      MockWebServer().use { httpSink ->
        httpSink.start(loopback, 0)
        val locations = listOf("/sink", httpsSink.loopbackUrl("/sink"), httpSink.loopbackUrl("/sink"))
        for (location in locations) {
          for (status in redirectStatuses) {
            httpsSink.enqueue(webp())
            httpSink.enqueue(webp())
            origin.enqueue(redirect(status, location))
            assertNull(illustration().await())
            assertEquals(illustrationPath, origin.takeRequest(5, TimeUnit.SECONDS)?.path)
          }
        }
        assertEquals(0, httpsSink.requestCount)
        assertEquals(0, httpSink.requestCount)
        assertEquals(locations.size * redirectStatuses.size, origin.requestCount)
      }
    }
  }

  @Test
  fun rejectsInvalidIllustrationResponsesAndDoesNotRetryFailures() {
    val responses = listOf(
      webp().removeHeader("Content-Type"),
      webp().setHeader("Content-Type", "image/jpeg"),
      webp().setHeader("Content-Type", "image/webp; charset=utf-8"),
      webp().addHeader("Content-Type", "image/webp"),
      webp().setHeader("Content-Encoding", "gzip"),
      webp().setResponseCode(206),
      webp(ByteArray(0)),
      webp(jpeg),
      MockResponse().setResponseCode(401),
      MockResponse().setResponseCode(503).setHeader("Retry-After", "0"),
      MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST),
    )
    for (response in responses) {
      origin.enqueue(response)
      assertNull(illustration().await())
      assertEquals(illustrationPath, origin.takeRequest(5, TimeUnit.SECONDS)?.path)
    }
    assertEquals(responses.size, origin.requestCount)
  }

  @Test
  fun rejectsTruncatedIllustration() {
    origin.protocols = listOf(Protocol.HTTP_1_1)
    origin.enqueue(webp().setHeader("Content-Length", webpBytes.size + 1)
      .setSocketPolicy(SocketPolicy.DISCONNECT_AT_END))
    val truncated = webpBytes.copyOf(webpBytes.size - 1)
    origin.enqueue(webp(truncated))
    origin.enqueue(webp().setChunkedBody(Buffer().write(truncated), 8))
    assertNull(illustration().await())
    assertNull(illustration().await())
    assertNull(illustration().await())
    assertEquals(3, origin.requestCount)
  }

  @Test
  fun boundsIllustrationsWithAndWithoutContentLength() {
    val max = MAX_ILLUSTRATION_BYTES.toInt()
    val maxFramed = webpBytes.copyOf(max).also {
      ByteBuffer.wrap(it).order(ByteOrder.LITTLE_ENDIAN).putInt(4, it.size - 8)
    }
    val oversized = maxFramed.copyOf(max + 1).also {
      ByteBuffer.wrap(it).order(ByteOrder.LITTLE_ENDIAN).putInt(4, it.size - 8)
    }
    for (bytes in listOf(ByteArray(0), webpBytes, maxFramed, oversized)) {
      for (response in listOf(webp(bytes), webp(bytes).removeHeader("Content-Length"))) {
        origin.enqueue(response)
        if (bytes.size in 1..max) assertArrayEquals(bytes, illustration().await())
        else assertNull(illustration().await())
      }
    }
    assertEquals(8, origin.requestCount)
    assertEquals(List(8) { Protocol.HTTP_2 }, protocols.toList())
  }

  @Test
  fun sharesRequestIdsAndCancelsIllustrationsOnDemandAndOnClose() {
    val arrived = CountDownLatch(1)
    val closingArrived = CountDownLatch(1)
    val release = CountDownLatch(1)
    origin.dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest): MockResponse {
        if (request.path == path) return image()
        if (request.body.readUtf8().contains("\"sceneVersion\":1")) arrived.countDown()
        else closingArrived.countDown()
        check(release.await(10, TimeUnit.SECONDS))
        return webp()
      }
    }
    try {
      val pending = illustration()
      assertTrue(arrived.await(5, TimeUnit.SECONDS))
      assertNull(illustration().await())
      assertNull(fetch(id = "illustration").await())
      transport.cancel("illustration")
      assertNull(pending.await())
      assertArrayEquals(jpeg, fetch(id = "illustration").await())

      val closing = illustration(version = "2")
      assertTrue(closingArrived.await(5, TimeUnit.SECONDS))
      transport.close()
      assertNull(closing.await())
      assertNull(illustration().await())
      assertEquals(3, origin.requestCount)
    } finally {
      release.countDown()
    }
  }

  @Test
  fun cancelsOnlyTheNamedRequestAndReleasesTheId() {
    checkCancellation(Protocol.HTTP_2)
  }

  @Test
  fun cancelsOnlyTheNamedHttp11RequestAndReleasesTheId() {
    origin.protocols = listOf(Protocol.HTTP_1_1)
    checkCancellation(Protocol.HTTP_1_1)
  }

  private fun checkCancellation(protocol: Protocol) {
    repeat(20) { trial ->
      cancellationTrial(protocol, trial)
    }
  }

  private fun cancellationTrial(protocol: Protocol, trial: Int) {
    val arrived = CountDownLatch(1)
    val release = CountDownLatch(1)
    val peers = CountDownLatch(2)
    val releasePeers = CountDownLatch(1)
    origin.dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest): MockResponse {
        if (request.path == path) {
          arrived.countDown()
          check(release.await(10, TimeUnit.SECONDS))
        } else {
          peers.countDown()
          check(releasePeers.await(10, TimeUnit.SECONDS))
        }
        return image()
      }
    }

    try {
      val original = fetch(id = "cancel-me")
      assertTrue(arrived.await(5, TimeUnit.SECONDS))
      assertNull(fetch(id = "cancel-me").await())
      transport.cancel("cancel-me")

      val otherUrl = origin.loopbackUrl("/api/replay/other/thumbnail")
      // Reuse the cancelled ID while its old response is still blocked at the server.
      val replacement = fetch(id = "cancel-me", url = otherUrl)
      val separate = fetch(id = "other", url = otherUrl)
      assertNull(original.await())
      assertTrue("trial $trial", peers.await(5, TimeUnit.SECONDS))
      releasePeers.countDown()
      assertArrayEquals(jpeg, separate.await())
      assertArrayEquals(jpeg, replacement.await())
      assertEquals(3 * (trial + 1), origin.requestCount)
      assertEquals(List(3) { protocol }, protocols.toList())
      protocols.clear()
    } finally {
      releasePeers.countDown()
      release.countDown()
    }
  }

  @Test
  fun teardownCancelsOutstandingRequestsAndRefusesNewOnes() {
    val arrived = CountDownLatch(2)
    val release = CountDownLatch(1)
    origin.dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest): MockResponse {
        arrived.countDown()
        check(release.await(10, TimeUnit.SECONDS))
        return image()
      }
    }

    try {
      val first = fetch(id = "first")
      val second = fetch(id = "second")
      assertTrue(arrived.await(5, TimeUnit.SECONDS))
      transport.close()
      assertNull(first.await())
      assertNull(second.await())
      assertNull(fetch().await())
      assertEquals(2, origin.requestCount)
    } finally {
      release.countDown()
    }
  }

  private fun tlsServer() = MockWebServer().apply {
    useHttps(serverTls.sslSocketFactory(), false)
    start(loopback, 0)
  }

  // Use the TLS fixture name independently of how the host resolves its loopback address.
  private fun MockWebServer.loopbackUrl(path: String) =
    url(path).newBuilder().host("localhost").build().toString()

  private fun image(bytes: ByteArray = jpeg) = MockResponse()
    .setBody(Buffer().write(bytes))
    .setHeader("Content-Type", "image/jpeg")

  private fun webp(bytes: ByteArray = webpBytes) = MockResponse()
    .setBody(Buffer().write(bytes))
    .setHeader("Content-Type", "image/webp")

  private fun illustration(
    id: String = "illustration",
    url: String = origin.loopbackUrl(illustrationPath),
    bearer: String = authorization,
    callId: String = "call_7",
    participant: String = "PA_synthetic-1",
    version: String = "1",
  ): CompletableFuture<ByteArray?> {
    val result = CompletableFuture<ByteArray?>()
    transport.fetchIllustration(id, url, bearer, callId, participant, version) { result.complete(it) }
    return result
  }

  private fun fetch(
    id: String = "preview",
    url: String = origin.loopbackUrl(path),
    bearer: String = authorization,
    grant: String = playbackId,
  ): CompletableFuture<ByteArray?> {
    val result = CompletableFuture<ByteArray?>()
    transport.fetch(id, url, bearer, grant) { result.complete(it) }
    return result
  }

  private fun report(
    id: String = "report",
    url: String = origin.loopbackUrl(playedPath),
    bearer: String = authorization,
    grant: String = playbackId,
  ): CompletableFuture<Boolean> {
    val result = CompletableFuture<Boolean>()
    transport.reportPlayed(id, url, bearer, grant) { result.complete(it) }
    return result
  }

  private fun <T> CompletableFuture<T>.await() = get(5, TimeUnit.SECONDS)

  private fun noContent() = MockResponse().setResponseCode(204)

  private fun redirect(status: Int, location: String) =
    MockResponse().setResponseCode(status).setHeader("Location", location)

  private companion object {
    val loopback: InetAddress = InetAddress.getByAddress("localhost", byteArrayOf(127, 0, 0, 1))
    const val path = "/api/replay/chapter_7/thumbnail"
    const val playedPath = "/api/replay/chapter_7/played"
    const val illustrationPath = "/api/chapter-illustration"
    const val authorization = "Bearer synthetic.adult.token"
    const val playbackId = "synthetic-playback-id"
    val redirectStatuses = listOf(301, 302, 303, 307, 308)
    val webpBytes: ByteArray = Base64.getDecoder().decode("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA")
  }
}
