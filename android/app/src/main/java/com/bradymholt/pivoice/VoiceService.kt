package com.bradymholt.pivoice

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Base64
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * Keeps a voice call with the Pi going while the screen is off. Runs as a foreground
 * service with the microphone type, holds a CPU and Wi-Fi lock, streams 16 kHz mic audio
 * to the bridge and plays Gemini's 24 kHz replies.
 */
class VoiceService : Service() {

    companion object {
        const val ACTION_START = "start"
        const val ACTION_STOP = "stop"
        const val ACTION_MUTE = "mute"
        const val ACTION_SEND = "send"
        const val EXTRA_TEXT = "text"
        private const val NOTIFICATION_ID = 1
        private const val CHANNEL = "call"
        private const val MIC_RATE = 16000
        private const val SPEAKER_RATE = 24000

        fun intent(ctx: Context, action: String): Intent =
            Intent(ctx, VoiceService::class.java).setAction(action)

        private val HEADSETS = setOf(
            AudioDeviceInfo.TYPE_WIRED_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            AudioDeviceInfo.TYPE_BLE_HEADSET,
        )
    }

    private val http = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    private var socket: WebSocket? = null
    @Volatile private var ready = false
    @Volatile private var active = false
    private var retry = 0
    private var target: Link.Target? = null
    private var callId = ""  // one per call; reconnects reuse it so the Pi keeps the same Claude Code session
    private val reconnect = Runnable { connect() }

    private var recorder: AudioRecord? = null
    private var echoCanceler: AcousticEchoCanceler? = null
    private var noiseSuppressor: NoiseSuppressor? = null
    private var track: AudioTrack? = null
    private var micThread: Thread? = null
    private var playThread: Thread? = null
    private val playQueue = LinkedBlockingQueue<ByteArray>()

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var focus: AudioFocusRequest? = null
    private val audio by lazy { getSystemService(AudioManager::class.java) }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> start()
            ACTION_STOP -> stop()
            ACTION_MUTE -> {
                Bridge.muted = !Bridge.muted
                Bridge.changed()
                updateNotification()
            }
            ACTION_SEND -> intent.getStringExtra(EXTRA_TEXT)?.let { sendText(it) }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        if (active) stop()
        super.onDestroy()
    }

    // ---- Call lifecycle -------------------------------------------------------------

    private fun start() {
        if (active) return
        createChannel()
        // Must be called promptly after startForegroundService, before anything can fail.
        startForeground(NOTIFICATION_ID, buildNotification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)

        val parsed = Link.parse(Link.saved(this))
        if (parsed == null) {
            Bridge.add(Bridge.Kind.ERROR, "Set the bridge link in Settings first.")
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return
        }
        target = parsed
        callId = java.util.UUID.randomUUID().toString()
        active = true
        retry = 0
        Bridge.inCall = true
        Bridge.muted = false
        setStatus("Connecting…")

        wakeLock = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PiVoice:call")
            .apply { setReferenceCounted(false); acquire() }
        wifiLock = applicationContext.getSystemService(WifiManager::class.java)
            .createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "PiVoice:call")
            .apply { setReferenceCounted(false); acquire() }

        try {
            startAudio()
        } catch (e: Exception) {
            Bridge.add(Bridge.Kind.ERROR, "Couldn't start the microphone: ${e.message}")
            stop()
            return
        }
        connect()
    }

    private fun stop() {
        if (!active) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return
        }
        active = false
        ready = false
        Bridge.main.removeCallbacks(reconnect)
        socket?.send(JSONObject().put("type", "hangup").toString()) // lets the Pi end the Claude Code session now
        socket?.close(1000, "Hung up")
        socket = null
        stopAudio()
        wakeLock?.release()
        wifiLock?.release()
        wakeLock = null
        wifiLock = null
        Bridge.inCall = false
        Bridge.muted = false
        Bridge.status = "Not connected"
        Bridge.changed()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    // ---- Audio ------------------------------------------------------------------------

    private fun startAudio() {
        val attrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()
        audio.mode = AudioManager.MODE_IN_COMMUNICATION
        routeOutput()
        focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN).setAudioAttributes(attrs).build()
            .also { audio.requestAudioFocus(it) }

        // Speaker: Gemini's 24 kHz 16-bit mono PCM.
        val outMin = AudioTrack.getMinBufferSize(SPEAKER_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val t = AudioTrack.Builder()
            .setAudioAttributes(attrs)
            .setAudioFormat(
                AudioFormat.Builder()
                    .setSampleRate(SPEAKER_RATE)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .build()
            )
            .setBufferSizeInBytes(outMin * 4)
            .setTransferMode(AudioTrack.MODE_STREAM)
            .build()
        t.play()
        track = t
        playThread = thread(name = "pivoice-play") {
            while (active) {
                val chunk = playQueue.poll(200, TimeUnit.MILLISECONDS) ?: continue
                try { t.write(chunk, 0, chunk.size) } catch (_: Exception) {}
            }
        }

        // Microphone: 16 kHz 16-bit mono PCM, sent in 100 ms chunks.
        val inMin = AudioRecord.getMinBufferSize(MIC_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val rec = AudioRecord(
            MediaRecorder.AudioSource.VOICE_COMMUNICATION,
            MIC_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            maxOf(inMin, 6400) * 2,
        )
        if (rec.state != AudioRecord.STATE_INITIALIZED) {
            rec.release()
            throw IllegalStateException("microphone not available")
        }
        if (AcousticEchoCanceler.isAvailable()) echoCanceler = AcousticEchoCanceler.create(rec.audioSessionId)?.apply { enabled = true }
        if (NoiseSuppressor.isAvailable()) noiseSuppressor = NoiseSuppressor.create(rec.audioSessionId)?.apply { enabled = true }
        rec.startRecording()
        recorder = rec
        micThread = thread(name = "pivoice-mic") {
            val buf = ByteArray(3200)
            while (active) {
                val n = rec.read(buf, 0, buf.size)
                if (n > 0 && ready && !Bridge.muted) socket?.send(buf.toByteString(0, n))
            }
        }
    }

    private fun stopAudio() {
        try { recorder?.stop() } catch (_: Exception) {}
        micThread?.join(500)
        playThread?.join(500)
        recorder?.release()
        echoCanceler?.release()
        noiseSuppressor?.release()
        track?.let { try { it.stop() } catch (_: Exception) {}; it.release() }
        recorder = null; echoCanceler = null; noiseSuppressor = null; track = null
        micThread = null; playThread = null
        playQueue.clear()
        focus?.let { audio.abandonAudioFocusRequest(it) }
        focus = null
        if (Build.VERSION.SDK_INT >= 31) {
            audio.clearCommunicationDevice()
        } else {
            @Suppress("DEPRECATION")
            audio.isSpeakerphoneOn = false
        }
        audio.mode = AudioManager.MODE_NORMAL
    }

    /** Headset or earbuds if connected, otherwise the loudspeaker (not the earpiece). */
    private fun routeOutput() {
        if (Build.VERSION.SDK_INT >= 31) {
            val devices = audio.availableCommunicationDevices
            val pick = devices.firstOrNull { it.type in HEADSETS }
                ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
            pick?.let { audio.setCommunicationDevice(it) }
        } else {
            val headset = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).any { it.type in HEADSETS }
            @Suppress("DEPRECATION")
            audio.isSpeakerphoneOn = !headset
        }
    }

    private fun flushPlayback() {
        playQueue.clear()
        track?.let {
            try { it.pause(); it.flush(); it.play() } catch (_: Exception) {}
        }
    }

    // ---- Connection to the bridge -------------------------------------------------------

    private fun connect() {
        if (!active) return
        val t = target ?: return
        setStatus(if (retry == 0) "Connecting…" else "Reconnecting…")
        socket = http.newWebSocket(Request.Builder().url("${t.wsUrl}&call=$callId").build(), Listener())
    }

    private fun dropped(code: Int?) {
        ready = false
        if (!active) return
        flushPlayback()
        if (code == 401) {
            Bridge.add(Bridge.Kind.ERROR, "The Pi rejected the token. Check the link in Settings.")
            stop()
            return
        }
        val delay = minOf(1000L shl minOf(retry, 4), 15000L)
        retry++
        setStatus("Disconnected. Retrying…")
        Bridge.main.removeCallbacks(reconnect)
        Bridge.main.postDelayed(reconnect, delay)
    }

    private fun sendText(text: String) {
        if (!ready) {
            Bridge.add(Bridge.Kind.ERROR, "Not connected yet.")
            return
        }
        socket?.send(JSONObject().put("type", "text").put("text", text).toString())
        Bridge.add(Bridge.Kind.YOU, text)
    }

    private inner class Listener : WebSocketListener() {
        private fun current(ws: WebSocket) = ws === socket

        override fun onOpen(webSocket: WebSocket, response: Response) {
            Bridge.main.post { if (current(webSocket)) retry = 0 }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            if (!current(webSocket)) return
            val m = try { JSONObject(text) } catch (_: Exception) { return }
            when (val type = m.optString("type")) {
                // Audio is handled here, off the main thread, to keep playback smooth.
                "audio" -> playQueue.offer(Base64.decode(m.optString("data"), Base64.DEFAULT))
                "interrupted" -> {
                    flushPlayback()
                    Bridge.main.post { Bridge.endTurn() }
                }
                "ready" -> {
                    ready = true
                    Bridge.main.post { setStatus("Connected") }
                }
                else -> Bridge.main.post { handle(type, m) }
            }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            Bridge.main.post { if (current(webSocket)) dropped(null) }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            val code = response?.code
            Bridge.main.post { if (current(webSocket)) dropped(code) }
        }
    }

    private fun handle(type: String, m: JSONObject) {
        when (type) {
            "you" -> Bridge.stream(Bridge.Kind.YOU, m.optString("text"))
            "claude" -> Bridge.stream(Bridge.Kind.GEMINI, m.optString("text"))
            "turnComplete" -> Bridge.endTurn()
            "job" -> {
                val status = m.optString("status")
                val label = mapOf("queued" to "queued", "running" to "running", "done" to "finished", "failed" to "failed")[status] ?: status
                val result = m.optString("result").takeIf { it.isNotEmpty() }?.let { "\n$it" } ?: ""
                Bridge.task(
                    m.optInt("id"),
                    if (status == "failed") Bridge.Kind.ERROR else Bridge.Kind.TASK,
                    "Claude Code task ${m.optInt("id")} $label: ${m.optString("task").take(140)}$result",
                )
            }
            "progress" -> Bridge.progress(m.optInt("id"), m.optString("text"))
            "status" -> setStatus(m.optString("text"))
            "error" -> {
                Bridge.add(Bridge.Kind.ERROR, m.optString("text"))
                setStatus("Error")
            }
        }
    }

    // ---- Notification ---------------------------------------------------------------------

    private fun setStatus(text: String) {
        Bridge.status = text
        Bridge.changed()
        updateNotification()
    }

    private fun createChannel() {
        val channel = NotificationChannel(CHANNEL, "Call with the Pi", NotificationManager.IMPORTANCE_LOW)
        getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }

    private fun updateNotification() {
        if (active) getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, buildNotification())
    }

    private fun buildNotification(): Notification {
        val flags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), flags)
        val mute = PendingIntent.getService(this, 1, intent(this, ACTION_MUTE), flags)
        val hangUp = PendingIntent.getService(this, 2, intent(this, ACTION_STOP), flags)
        val icon = Icon.createWithResource(this, R.drawable.ic_mic)
        val builder = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_mic)
            .setContentTitle(if (Bridge.muted) "Pi Voice · muted" else "Pi Voice")
            .setContentText(Bridge.status)
            .setOngoing(true)
            .setContentIntent(open)
            .setCategory(Notification.CATEGORY_SERVICE)
            .addAction(Notification.Action.Builder(icon, if (Bridge.muted) "Unmute" else "Mute", mute).build())
            .addAction(Notification.Action.Builder(icon, "Hang up", hangUp).build())
        if (Build.VERSION.SDK_INT >= 31) builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        return builder.build()
    }
}
