package expo.modules.visparnative

import android.content.Context
import android.hardware.ConsumerIrManager
import android.net.wifi.WifiManager
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.BufferedOutputStream
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStreamReader
import java.io.PrintWriter
import java.io.RandomAccessFile
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.net.URLEncoder
import java.security.SecureRandom
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Semaphore
import kotlin.concurrent.thread

/**
 * Vispar LAN remote + IR blaster.
 * TCP: newline-delimited JSON between phone (client) and TV (server) on the home Wi-Fi.
 * UDP: broadcast discovery so the phone finds TVs without typing an IP.
 * IR: ConsumerIrManager transmit for phones with an IR blaster (e.g. POCO X7 Pro).
 * HTTP file server: streams a downloaded file (plus subtitle sidecar) from the phone
 * to the TV over the LAN with Range support, so seeking works. Only files explicitly
 * registered via serveFile are reachable, under an unguessable token path.
 */
class VisparNativeModule : Module() {
  private val peers = ConcurrentHashMap<String, PrintWriter>()
  private val sockets = ConcurrentHashMap<String, Socket>()
  @Volatile private var server: ServerSocket? = null
  @Volatile private var udpResponder: DatagramSocket? = null
  @Volatile private var udpListener: DatagramSocket? = null
  private var multicastLock: WifiManager.MulticastLock? = null

  // ---------- LAN HTTP file server (phone downloads -> TV) ----------
  private val fileServerPort = 47833
  private val fileServerLock = Any()
  @Volatile private var fileServer: ServerSocket? = null
  /** token -> absolute file path; only these files are ever served. */
  private val fileRegistry = ConcurrentHashMap<String, String>()
  /** Cap parallel streams (video + subtitle + a seek or two is plenty). */
  private val filePermits = Semaphore(8)
  private val secureRandom = SecureRandom()

  private fun emit(name: String, body: Map<String, Any?>) {
    try { sendEvent(name, body) } catch (_: Exception) {}
  }

  private fun registerPeer(id: String, socket: Socket) {
    sockets[id] = socket
    peers[id] = PrintWriter(socket.getOutputStream(), true)
    emit("onPeer", mapOf("peerId" to id, "connected" to true, "host" to socket.inetAddress.hostAddress))
    thread(isDaemon = true) {
      try {
        socket.keepAlive = true
        val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))
        val sb = StringBuilder()
        while (true) {
          val ch = reader.read()
          if (ch < 0) break
          if (ch == '\n'.code) {
            val line = sb.toString(); sb.setLength(0)
            if (line.isNotBlank()) emit("onMessage", mapOf("peerId" to id, "data" to line))
          } else {
            sb.append(ch.toChar())
            if (sb.length > 65536) break // oversized line: drop the peer
          }
        }
      } catch (_: Exception) {
      } finally {
        peers.remove(id); sockets.remove(id)
        try { socket.close() } catch (_: Exception) {}
        emit("onPeer", mapOf("peerId" to id, "connected" to false))
      }
    }
  }

  /**
   * LAN IPv4 of this device. With a VPN/mobile-data interface up, the first IPv4
   * enumerated may be unreachable from the TV, so prefer: same /24 as [peerHost]
   * (the TV), then wlan interfaces, excluding tun/ppp (VPN) interfaces.
   */
  private fun localIp(peerHost: String? = null): String? {
    val candidates = mutableListOf<Pair<String, String>>() // iface name to host
    try {
      for (iface in Collections.list(NetworkInterface.getNetworkInterfaces())) {
        if (!iface.isUp || iface.isLoopback) continue
        val name = iface.name.lowercase()
        if (name.startsWith("tun") || name.startsWith("ppp") || name.startsWith("rmnet")) continue
        for (addr in Collections.list(iface.inetAddresses)) {
          val host = addr.hostAddress ?: continue
          if (!addr.isLoopbackAddress && host.contains('.')) candidates.add(name to host)
        }
      }
    } catch (_: Exception) {}
    if (peerHost != null) {
      val prefix = peerHost.substringBeforeLast('.', "")
      candidates.firstOrNull { prefix.isNotEmpty() && it.second.substringBeforeLast('.', "") == prefix }
        ?.let { return it.second }
    }
    return candidates.firstOrNull { it.first.startsWith("wlan") }?.second
      ?: candidates.firstOrNull()?.second
  }

  /** Percent-decode (%XX as UTF-8 bytes); '+' stays literal, unlike URLDecoder. */
  private fun percentDecode(s: String): String {
    if (!s.contains('%')) return s
    val bytes = ByteArrayOutputStream()
    var i = 0
    while (i < s.length) {
      val hex = if (s[i] == '%' && i + 2 < s.length) s.substring(i + 1, i + 3).toIntOrNull(16) else null
      if (hex != null) {
        bytes.write(hex)
        i += 3
      } else {
        var j = i
        while (j < s.length && !(s[j] == '%' && j + 2 < s.length && s.substring(j + 1, j + 3).toIntOrNull(16) != null)) j++
        val chunk = s.substring(i, j).toByteArray(Charsets.UTF_8)
        bytes.write(chunk, 0, chunk.size)
        i = j
      }
    }
    return String(bytes.toByteArray(), Charsets.UTF_8)
  }

  /** Accept a plain path or a file:// URI (what expo-file-system hands out). */
  private fun fileFromPath(raw: String): File? {
    var p = raw.trim()
    if (p.isEmpty()) return null
    if (p.startsWith("file://", ignoreCase = true)) {
      p = p.substring(7) // file:///data/... -> /data/...
      if (p.startsWith("localhost/", ignoreCase = true)) p = p.substring(9) // keep the leading '/'
    }
    val file = File(percentDecode(p))
    return if (file.isFile) file else null
  }

  private fun newFileToken(): String {
    val bytes = ByteArray(16)
    secureRandom.nextBytes(bytes)
    return bytes.joinToString("") { "%02x".format(it.toInt() and 0xff) }
  }

  private fun ensureFileServer(): Boolean {
    synchronized(fileServerLock) {
      val existing = fileServer
      if (existing != null && !existing.isClosed) return true
      return try {
        val srv = ServerSocket()
        srv.reuseAddress = true
        srv.bind(InetSocketAddress("0.0.0.0", fileServerPort), 8)
        fileServer = srv
        thread(isDaemon = true) {
          while (!srv.isClosed) {
            val socket = try {
              srv.accept()
            } catch (_: Exception) {
              if (srv.isClosed) break
              try { Thread.sleep(100) } catch (_: Exception) {}
              continue
            }
            if (!filePermits.tryAcquire()) {
              respondSimple(socket, 503, "Service Unavailable")
              try { socket.close() } catch (_: Exception) {}
              continue
            }
            thread(isDaemon = true) {
              try {
                handleFileRequest(socket)
              } finally {
                filePermits.release()
                try { socket.close() } catch (_: Exception) {}
              }
            }
          }
        }
        true
      } catch (_: Exception) {
        fileServer = null
        false
      }
    }
  }

  private fun stopFileServerInternal() {
    synchronized(fileServerLock) {
      try { fileServer?.close() } catch (_: Exception) {}
      fileServer = null
      fileRegistry.clear()
    }
  }

  private fun respondSimple(socket: Socket, code: Int, text: String) {
    try {
      val out = socket.getOutputStream()
      out.write("HTTP/1.1 $code $text\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(Charsets.US_ASCII))
      out.flush()
    } catch (_: Exception) {}
  }

  private fun contentTypeFor(name: String): String =
    when (name.substringAfterLast('.', "").lowercase()) {
      "mp4", "m4v" -> "video/mp4"
      "mkv" -> "video/x-matroska"
      "webm" -> "video/webm"
      "mov" -> "video/quicktime"
      "avi" -> "video/x-msvideo"
      "ts" -> "video/mp2t"
      "mp3" -> "audio/mpeg"
      "m4a" -> "audio/mp4"
      "srt" -> "application/x-subrip; charset=utf-8"
      "vtt" -> "text/vtt; charset=utf-8"
      "ass", "ssa" -> "text/plain; charset=utf-8"
      else -> "application/octet-stream"
    }

  /**
   * Parse a Range header against the file length.
   * Returns longArrayOf(start, end) inclusive, longArrayOf(-1, -1) for a well-formed
   * but unsatisfiable range (416), or null to ignore the header and serve the whole
   * file (absent/malformed range; RFC 9110 allows ignoring it).
   */
  private fun parseRange(header: String?, length: Long): LongArray? {
    if (header == null || length <= 0) return null
    val value = header.trim()
    if (!value.startsWith("bytes=", ignoreCase = true)) return null
    // Multi-range: serve the first range only; players here never ask for more.
    val spec = value.substring(6).substringBefore(',').trim()
    val dash = spec.indexOf('-')
    if (dash < 0) return null
    val startPart = spec.substring(0, dash).trim()
    val endPart = spec.substring(dash + 1).trim()
    if (startPart.isEmpty()) {
      val suffix = endPart.toLongOrNull() ?: return null
      if (suffix <= 0) return longArrayOf(-1, -1)
      return longArrayOf(maxOf(0L, length - suffix), length - 1)
    }
    val start = startPart.toLongOrNull() ?: return null
    if (start < 0) return null
    if (start >= length) return longArrayOf(-1, -1)
    val end = if (endPart.isEmpty()) length - 1 else minOf(endPart.toLongOrNull() ?: return null, length - 1)
    if (end < start) return longArrayOf(-1, -1)
    return longArrayOf(start, end)
  }

  private fun handleFileRequest(socket: Socket) {
    try {
      socket.soTimeout = 20000
      val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.ISO_8859_1))
      val requestLine = reader.readLine() ?: return
      if (requestLine.length > 8192) { respondSimple(socket, 414, "URI Too Long"); return }
      // Drain headers before responding, so the reply is not lost to a RST.
      val headers = HashMap<String, String>()
      var headerLines = 0
      while (true) {
        val line = reader.readLine() ?: break
        if (line.isEmpty()) break
        if (++headerLines > 64 || line.length > 8192) { respondSimple(socket, 431, "Request Header Fields Too Large"); return }
        val colon = line.indexOf(':')
        if (colon > 0) headers[line.substring(0, colon).trim().lowercase()] = line.substring(colon + 1).trim()
      }
      val parts = requestLine.split(" ")
      if (parts.size < 2) { respondSimple(socket, 400, "Bad Request"); return }
      val method = parts[0]
      val isHead = method.equals("HEAD", ignoreCase = true)
      if (!isHead && !method.equals("GET", ignoreCase = true)) {
        respondSimple(socket, 405, "Method Not Allowed"); return
      }
      // /f/<token>/<filename> — the filename is cosmetic (player content-type hint);
      // the token alone decides what, if anything, is served.
      val segments = parts[1].substringBefore('?').split("/")
      val registered = if (segments.size >= 4 && segments[1] == "f") fileRegistry[segments[2]] else null
      if (registered == null) { respondSimple(socket, 404, "Not Found"); return }
      val file = File(registered)
      if (!file.isFile) { respondSimple(socket, 404, "Not Found"); return }
      val length = file.length()
      val range = parseRange(headers["range"], length)
      if (range != null && range[0] < 0) {
        val out = socket.getOutputStream()
        out.write(
          ("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */$length\r\n" +
            "Accept-Ranges: bytes\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").toByteArray(Charsets.US_ASCII)
        )
        out.flush()
        return
      }
      val start = range?.get(0) ?: 0L
      val end = range?.get(1) ?: (length - 1)
      val count = if (length == 0L) 0L else end - start + 1
      // Open before writing headers, so a vanished file is a clean 404, not a broken 200.
      RandomAccessFile(file, "r").use { raf ->
        val out = BufferedOutputStream(socket.getOutputStream(), 65536)
        val head = StringBuilder()
        head.append(if (range != null) "HTTP/1.1 206 Partial Content\r\n" else "HTTP/1.1 200 OK\r\n")
        head.append("Content-Type: ").append(contentTypeFor(file.name)).append("\r\n")
        head.append("Accept-Ranges: bytes\r\n")
        if (range != null) head.append("Content-Range: bytes ").append(start).append('-').append(end).append('/').append(length).append("\r\n")
        head.append("Content-Length: ").append(count).append("\r\n")
        head.append("Cache-Control: no-cache\r\n")
        head.append("Connection: close\r\n\r\n")
        out.write(head.toString().toByteArray(Charsets.US_ASCII))
        if (!isHead && count > 0) {
          raf.seek(start)
          var remaining = count
          val buf = ByteArray(65536)
          while (remaining > 0) {
            val read = raf.read(buf, 0, minOf(buf.size.toLong(), remaining).toInt())
            if (read < 0) break
            out.write(buf, 0, read)
            remaining -= read
          }
        }
        out.flush()
      }
    } catch (_: Exception) {
      // Client went away mid-stream (seek/close on the TV): normal, stay quiet.
    }
  }

  override fun definition() = ModuleDefinition {
    Name("VisparNative")
    Events("onMessage", "onPeer", "onDiscover")

    AsyncFunction<String?>("localIp") { localIp() }

    AsyncFunction<Int, Int>("startServer") { port: Int ->
      server?.close()
      val srv = ServerSocket(port)
      server = srv
      thread(isDaemon = true) {
        while (!srv.isClosed) {
          try {
            val socket = srv.accept()
            if (sockets.size >= 8) { try { socket.close() } catch (_: Exception) {} }
            else registerPeer("p${System.nanoTime()}", socket)
          } catch (_: Exception) { break }
        }
      }
      srv.localPort
    }

    AsyncFunction("stopServer") {
      try { server?.close() } catch (_: Exception) {}
      server = null
      for ((_, s) in sockets) try { s.close() } catch (_: Exception) {}
      sockets.clear(); peers.clear()
    }

    AsyncFunction<String, String, Int>("connect") { host: String, port: Int ->
      val socket = Socket()
      socket.connect(java.net.InetSocketAddress(host, port), 5000)
      val id = "c${System.nanoTime()}"
      registerPeer(id, socket)
      id
    }

    AsyncFunction("disconnect") { peerId: String ->
      try { sockets[peerId]?.close() } catch (_: Exception) {}
    }

    AsyncFunction("sendTo") { peerId: String, data: String ->
      peers[peerId]?.println(data)
    }

    AsyncFunction("broadcast") { data: String ->
      for ((_, w) in peers) w.println(data)
    }

    // TV side: answer UDP discovery broadcasts with name + TCP port.
    AsyncFunction("startDiscoveryResponder") { name: String, tcpPort: Int ->
      udpResponder?.close()
      val ctx = appContext.reactContext ?: return@AsyncFunction
      val wifi = ctx.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
      try { multicastLock?.release() } catch (_: Exception) {}
      multicastLock = wifi?.createMulticastLock("vispar")?.apply { setReferenceCounted(true); acquire() }
      val sock = DatagramSocket(47831)
      sock.broadcast = true
      udpResponder = sock
      thread(isDaemon = true) {
        val buf = ByteArray(1024)
        while (!sock.isClosed) {
          try {
            val packet = DatagramPacket(buf, buf.size)
            sock.receive(packet)
            val msg = String(packet.data, 0, packet.length, Charsets.UTF_8)
            if (msg.startsWith("VISPAR_DISCOVER")) {
              val reply = "VISPAR_TV|$name|$tcpPort".toByteArray(Charsets.UTF_8)
              sock.send(DatagramPacket(reply, reply.size, packet.address, packet.port))
            }
          } catch (_: Exception) { break }
        }
      }
    }

    AsyncFunction("stopDiscoveryResponder") {
      try { udpResponder?.close() } catch (_: Exception) {}
      udpResponder = null
      try { multicastLock?.release() } catch (_: Exception) {}
      multicastLock = null
    }

    // Phone side: broadcast once; replies arrive as onDiscover events.
    AsyncFunction("discover") {
      udpListener?.close()
      val sock = DatagramSocket()
      sock.broadcast = true
      sock.soTimeout = 4000
      udpListener = sock
      thread(isDaemon = true) {
        try {
          val payload = "VISPAR_DISCOVER".toByteArray(Charsets.UTF_8)
          sock.send(DatagramPacket(payload, payload.size, InetAddress.getByName("255.255.255.255"), 47831))
          val buf = ByteArray(1024)
          while (!sock.isClosed) {
            val packet = DatagramPacket(buf, buf.size)
            sock.receive(packet)
            val msg = String(packet.data, 0, packet.length, Charsets.UTF_8)
            val parts = msg.split("|")
            if (parts.size >= 3 && parts[0] == "VISPAR_TV") {
              emit("onDiscover", mapOf("host" to packet.address.hostAddress, "name" to parts[1], "port" to (parts[2].toIntOrNull() ?: 47832)))
            }
          }
        } catch (_: Exception) {
        } finally {
          try { sock.close() } catch (_: Exception) {}
        }
      }
    }

    // Phone side: register a downloaded file (or its subtitle) for LAN streaming to
    // the TV and return its token URL, or null when the file/IP/server is unavailable.
    // Re-registering the same file reuses its token, so repeated taps do not grow
    // the registry or invalidate a URL the TV is already playing.
    AsyncFunction<String?, String, String?>("serveFile") { path: String, peerHost: String? ->
      val file = fileFromPath(path) ?: return@AsyncFunction null
      val ip = localIp(peerHost) ?: return@AsyncFunction null
      if (!ensureFileServer()) return@AsyncFunction null
      val absolute = file.absolutePath
      val token = fileRegistry.entries.firstOrNull { it.value == absolute }?.key
        ?: newFileToken().also { fileRegistry[it] = absolute }
      val name = URLEncoder.encode(file.name, "UTF-8").replace("+", "%20")
      "http://$ip:$fileServerPort/f/$token/$name"
    }

    AsyncFunction("stopFileServer") {
      stopFileServerInternal()
    }

    OnDestroy {
      stopFileServerInternal()
      try { server?.close() } catch (_: Exception) {}
      try { udpResponder?.close() } catch (_: Exception) {}
      try { udpListener?.close() } catch (_: Exception) {}
      for ((_, s) in sockets) try { s.close() } catch (_: Exception) {}
      sockets.clear(); peers.clear()
      try { multicastLock?.release() } catch (_: Exception) {}
      multicastLock = null
    }

    // ---------- IR blaster ----------
    AsyncFunction<Boolean>("irAvailable") {
      val ctx = appContext.reactContext ?: return@AsyncFunction false
      val ir = ctx.getSystemService(Context.CONSUMER_IR_SERVICE) as? ConsumerIrManager
      ir?.hasIrEmitter() == true
    }

    AsyncFunction("irTransmit") { frequency: Int, pattern: List<Int> ->
      val ctx = appContext.reactContext ?: throw Exception("no context")
      val ir = ctx.getSystemService(Context.CONSUMER_IR_SERVICE) as? ConsumerIrManager
        ?: throw Exception("no IR service")
      if (!ir.hasIrEmitter()) throw Exception("no IR emitter on this phone")
      ir.transmit(frequency, pattern.toIntArray())
    }
  }
}
