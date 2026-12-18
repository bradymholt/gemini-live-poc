package com.bradymholt.pivoice

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.text.style.StyleSpan
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowInsets
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

class MainActivity : Activity() {

    private lateinit var statusView: TextView
    private lateinit var settingsBox: LinearLayout
    private lateinit var linkInput: EditText
    private lateinit var batteryButton: Button
    private lateinit var scroll: ScrollView
    private lateinit var transcript: TextView
    private lateinit var textInput: EditText
    private lateinit var callButton: Button
    private lateinit var muteButton: Button

    private val blue = Color.parseColor("#2F6DF6")
    private val red = Color.parseColor("#E5484D")

    private fun Int.dp() = (this * resources.displayMetrics.density).toInt()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(buildUi())
        val link = Link.saved(this)
        linkInput.setText(link)
        settingsBox.visibility = if (Link.parse(link) == null) View.VISIBLE else View.GONE
    }

    override fun onStart() {
        super.onStart()
        Bridge.listener = { render() }
        render()
    }

    override fun onStop() {
        Bridge.listener = null
        super.onStop()
    }

    // ---- UI ------------------------------------------------------------------------------

    private fun buildUi(): View {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(16.dp(), 12.dp(), 16.dp(), 16.dp())
        }
        val pad = root.paddingLeft
        if (Build.VERSION.SDK_INT >= 30) {
            root.setOnApplyWindowInsetsListener { v, insets ->
                val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime())
                v.setPadding(pad + bars.left, 12.dp() + bars.top, pad + bars.right, 16.dp() + bars.bottom)
                WindowInsets.CONSUMED
            }
        } else {
            root.fitsSystemWindows = true
        }

        // Header: title, status, settings toggle
        val header = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
        header.addView(TextView(this).apply {
            text = "Pi Voice"
            textSize = 20f
            setTypeface(typeface, Typeface.BOLD)
        })
        statusView = TextView(this).apply {
            textSize = 14f
            alpha = 0.7f
            setPadding(12.dp(), 0, 0, 0)
        }
        header.addView(statusView, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        header.addView(Button(this).apply {
            text = "Settings"
            isAllCaps = false
            setOnClickListener {
                settingsBox.visibility = if (settingsBox.visibility == View.VISIBLE) View.GONE else View.VISIBLE
            }
        })
        root.addView(header)

        // Settings: bridge link and battery exemption
        settingsBox = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(0, 8.dp(), 0, 8.dp())
        }
        settingsBox.addView(TextView(this).apply {
            text = "Bridge link (the one with #token= that start.sh prints):"
            textSize = 14f
        })
        linkInput = EditText(this).apply {
            hint = "https://your-pi.ts.net:8444/#token=…"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            isSingleLine = true
        }
        settingsBox.addView(linkInput, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        val settingsRow = LinearLayout(this)
        settingsRow.addView(Button(this).apply {
            text = "Save link"
            isAllCaps = false
            setOnClickListener { saveLink() }
        })
        batteryButton = Button(this).apply {
            text = "Allow running in background"
            isAllCaps = false
            setOnClickListener { askBatteryExemption() }
        }
        settingsRow.addView(batteryButton)
        settingsBox.addView(settingsRow)
        root.addView(settingsBox)

        // Transcript
        transcript = TextView(this).apply {
            textSize = 16f
            setTextIsSelectable(true)
            setPadding(0, 8.dp(), 0, 8.dp())
        }
        scroll = ScrollView(this).apply { addView(transcript) }
        root.addView(scroll, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))

        // Type a message
        val textRow = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
        textInput = EditText(this).apply {
            hint = "Or type a message"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
            imeOptions = EditorInfo.IME_ACTION_SEND
            isSingleLine = true
            setOnEditorActionListener { _, id, _ -> if (id == EditorInfo.IME_ACTION_SEND) { sendTyped(); true } else false }
        }
        textRow.addView(textInput, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        textRow.addView(Button(this).apply {
            text = "Send"
            isAllCaps = false
            setOnClickListener { sendTyped() }
        })
        root.addView(textRow)

        // Call controls
        val callRow = LinearLayout(this).apply {
            gravity = Gravity.CENTER
            setPadding(0, 12.dp(), 0, 0)
        }
        muteButton = Button(this).apply {
            isAllCaps = false
            textSize = 16f
            setOnClickListener { startService(VoiceService.intent(this@MainActivity, VoiceService.ACTION_MUTE)) }
        }
        callRow.addView(muteButton, LinearLayout.LayoutParams(0, 64.dp(), 1f).apply { marginEnd = 12.dp() })
        callButton = Button(this).apply {
            isAllCaps = false
            textSize = 18f
            setTextColor(Color.WHITE)
            setOnClickListener { if (Bridge.inCall) hangUp() else startCall() }
        }
        callRow.addView(callButton, LinearLayout.LayoutParams(0, 64.dp(), 2f))
        root.addView(callRow)

        return root
    }

    private fun render() {
        statusView.text = Bridge.status
        callButton.text = if (Bridge.inCall) "Hang up" else "Start call"
        callButton.background = GradientDrawable().apply {
            cornerRadius = 32.dp().toFloat()
            setColor(if (Bridge.inCall) red else blue)
        }
        muteButton.visibility = if (Bridge.inCall) View.VISIBLE else View.GONE
        muteButton.text = if (Bridge.muted) "Unmute" else "Mute"
        batteryButton.visibility =
            if (getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)) View.GONE else View.VISIBLE

        val sb = SpannableStringBuilder()
        for (line in Bridge.lines) {
            if (sb.isNotEmpty()) sb.append("\n\n")
            val (label, color) = when (line.kind) {
                Bridge.Kind.YOU -> "You: " to blue
                Bridge.Kind.GEMINI -> "Gemini: " to null
                Bridge.Kind.TASK -> "" to Color.GRAY
                Bridge.Kind.ERROR -> "" to red
            }
            val start = sb.length
            sb.append(label)
            sb.setSpan(StyleSpan(Typeface.BOLD), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            sb.append(line.text)
            if (color != null) sb.setSpan(ForegroundColorSpan(color), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        }
        if (sb.isEmpty()) sb.append(
            if (Link.parse(Link.saved(this)) == null) "Paste your bridge link in Settings, then tap Start call."
            else "Tap Start call, then just talk. The call keeps going with the screen off. Hang up from here or the notification."
        )
        transcript.text = sb
        scroll.post { scroll.fullScroll(View.FOCUS_DOWN) }
    }

    // ---- Actions -------------------------------------------------------------------------

    private fun saveLink() {
        val link = linkInput.text.toString().trim()
        if (Link.parse(link) == null) {
            linkInput.error = "Needs to look like https://host:8444/#token=…"
            return
        }
        Link.save(this, link)
        settingsBox.visibility = View.GONE
        render()
    }

    private fun startCall() {
        if (Link.parse(Link.saved(this)) == null) {
            settingsBox.visibility = View.VISIBLE
            linkInput.error = "Paste the bridge link first"
            return
        }
        val needed = mutableListOf(Manifest.permission.RECORD_AUDIO)
        if (Build.VERSION.SDK_INT >= 33) needed += Manifest.permission.POST_NOTIFICATIONS
        val missing = needed.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (missing.isNotEmpty()) {
            requestPermissions(missing.toTypedArray(), 1)
            return
        }
        startForegroundService(VoiceService.intent(this, VoiceService.ACTION_START))
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            startForegroundService(VoiceService.intent(this, VoiceService.ACTION_START))
        } else {
            Bridge.add(Bridge.Kind.ERROR, "Pi Voice needs the microphone to make calls.")
        }
    }

    private fun hangUp() {
        startService(VoiceService.intent(this, VoiceService.ACTION_STOP))
    }

    private fun sendTyped() {
        val text = textInput.text.toString().trim()
        if (text.isEmpty()) return
        if (!Bridge.inCall) {
            Bridge.add(Bridge.Kind.ERROR, "Start a call first.")
            return
        }
        startService(VoiceService.intent(this, VoiceService.ACTION_SEND).putExtra(VoiceService.EXTRA_TEXT, text))
        textInput.setText("")
    }

    @Suppress("BatteryLife")
    private fun askBatteryExemption() {
        startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
    }
}
