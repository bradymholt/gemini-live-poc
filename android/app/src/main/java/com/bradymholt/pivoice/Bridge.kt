package com.bradymholt.pivoice

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper

/** State shared by the call service and the screen. Change it on the main thread only. */
object Bridge {
    enum class Kind { YOU, GEMINI, TASK, ERROR }
    class Line(val kind: Kind, var text: String)

    val main = Handler(Looper.getMainLooper())
    val lines = ArrayList<Line>()
    var status = "Not connected"
    var inCall = false
    @Volatile var muted = false
    var listener: (() -> Unit)? = null

    private var streaming: Line? = null // the line that live transcription is appended to

    fun changed() = listener?.invoke()

    fun add(kind: Kind, text: String) {
        lines.add(Line(kind, text))
        streaming = null
        while (lines.size > 200) lines.removeAt(0)
        changed()
    }

    /** Appends live transcription to the current line, or starts a new one. */
    fun stream(kind: Kind, text: String) {
        val line = streaming
        if (line != null && line.kind == kind) {
            line.text += text
            changed()
        } else {
            add(kind, text)
            streaming = lines.last()
        }
    }

    fun endTurn() {
        streaming = null
    }

    private val taskLines = HashMap<Int, Line>()

    /** Shows a Claude Code task. A status change replaces its earlier line and moves it to the bottom. */
    fun task(id: Int, kind: Kind, text: String) {
        taskLines[id]?.let { lines.remove(it) }
        add(kind, text)
        taskLines[id] = lines.last()
    }

    /** Shows the step a running task is on, under its first line. */
    fun progress(id: Int, step: String) {
        val line = taskLines[id] ?: return
        line.text = line.text.substringBefore('\n') + "\n→ " + step
        changed()
    }
}

/** The bridge link, as printed by start.sh: https://host:port/#token=XXXX */
object Link {
    class Target(val wsUrl: String, val host: String)

    fun saved(ctx: Context): String =
        ctx.getSharedPreferences("pivoice", Context.MODE_PRIVATE).getString("link", "") ?: ""

    fun save(ctx: Context, link: String) =
        ctx.getSharedPreferences("pivoice", Context.MODE_PRIVATE).edit().putString("link", link.trim()).apply()

    fun parse(raw: String): Target? {
        val uri = Uri.parse(raw.trim())
        val scheme = uri.scheme ?: return null
        if (scheme != "https" && scheme != "http") return null
        val host = uri.host?.takeIf { it.isNotEmpty() } ?: return null
        val token = Regex("token=([^&]+)").find(uri.encodedFragment ?: uri.encodedQuery ?: "")
            ?.groupValues?.get(1) ?: return null
        val port = if (uri.port > 0) ":${uri.port}" else ""
        val ws = if (scheme == "https") "wss" else "ws"
        return Target("$ws://$host$port/ws?token=${Uri.encode(Uri.decode(token))}", "$host$port")
    }
}
