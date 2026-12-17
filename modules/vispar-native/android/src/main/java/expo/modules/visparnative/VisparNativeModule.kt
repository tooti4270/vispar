package expo.modules.visparnative

import android.content.Context
import android.hardware.ConsumerIrManager
import android.net.wifi.WifiManager
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.PrintWriter
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import kotlin.concurrent.thread

/**
 * Vispar LAN remote + IR blaster.
 * TCP: newline-delimited JSON between phone (client) and TV (server) on the home Wi-Fi.
 * UDP: broadcast discovery so the phone finds TVs without typing an IP.
 * IR: ConsumerIrManager transmit for phones with an IR blaster (e.g. POCO X7 Pro).
 */
class VisparNativeModule : Module() {
  private val peers = ConcurrentHashMap<String, PrintWriter>()
  private val sockets = ConcurrentHashMap<String, Socket>()
  @Volatile private var server: ServerSocket? = null
  @Volatile private var udpResponder: DatagramSocket? = null
  @Volatile private var udpListener: DatagramSocket? = null
  private var multicastLock: WifiManager.MulticastLock? = null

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

  private fun localIp(): String? {
    try {
      for (iface in Collections.list(NetworkInterface.getNetworkInterfaces())) {
        if (!iface.isUp || iface.isLoopback) continue
        for (addr in Collections.list(iface.inetAddresses)) {
          val host = addr.hostAddress ?: continue
          if (!addr.isLoopbackAddress && host.contains('.')) return host
        }
      }
    } catch (_: Exception) {}
    return null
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

    OnDestroy {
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
