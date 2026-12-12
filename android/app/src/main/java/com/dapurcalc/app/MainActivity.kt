package com.dapurcalc.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.provider.Settings
import java.io.File
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat

class MainActivity : Activity() {

    private lateinit var webView: WebView
    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null

    companion object {
        private const val FILE_CHOOSER_REQ = 2001
        private const val NOTIF_PERM_REQ = 2002
        private const val ALARM_AUDIO_REQ = 2003
        private const val VIRTUAL_HOST = "dapur.local"
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        requestNotifPermissionIfNeeded()

        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = true
            settings.databaseEnabled = true
            setBackgroundColor(0xFF0C0D0F.toInt())

            addJavascriptInterface(DapurNativeBridge(), "DapurNative")

            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView?,
                    request: WebResourceRequest?
                ): WebResourceResponse? {
                    val uri = request?.url ?: return null
                    if (uri.host != VIRTUAL_HOST) return null
                    var path = uri.path?.trimStart('/').orEmpty()
                    if (path.isEmpty()) path = "index.html"
                    return runCatching {
                        val stream = assets.open("www/$path")
                        WebResourceResponse(guessMime(path), "UTF-8", stream)
                    }.getOrNull()
                }

                override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    request: WebResourceRequest?
                ): Boolean {
                    val url = request?.url?.toString() ?: return false
                    if (url.startsWith("https://$VIRTUAL_HOST")) return false
                    runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
                    return true
                }
            }

            webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?
                ): Boolean {
                    fileUploadCallback?.onReceiveValue(null)
                    fileUploadCallback = filePathCallback
                    val intent = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                    }
                    runCatching { startActivityForResult(intent, FILE_CHOOSER_REQ) }
                        .onFailure {
                            fileUploadCallback = null
                            return false
                        }
                    return true
                }
            }
        }

        setContentView(webView)
        webView.loadUrl("https://$VIRTUAL_HOST/index.html")
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        setIntent(intent)
        webView.evaluateJavascript("window.__dapurOnResume && window.__dapurOnResume();", null)
    }

    override fun onResume() {
        super.onResume()
        if (::webView.isInitialized) {
            webView.evaluateJavascript("window.__dapurOnResume && window.__dapurOnResume();", null)
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == FILE_CHOOSER_REQ) {
            val res = WebChromeClient.FileChooserParams.parseResult(resultCode, data)
            fileUploadCallback?.onReceiveValue(res)
            fileUploadCallback = null
        } else if (requestCode == ALARM_AUDIO_REQ && resultCode == RESULT_OK) {
            val uri = data?.data ?: return
            savePickedAlarmAudio(uri)
            webView.evaluateJavascript("window.__dapurOnResume && window.__dapurOnResume();", null)
        }
    }

    private fun savePickedAlarmAudio(uri: Uri) {
        runCatching {
            var displayName = "Audio kustom"
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (idx >= 0) displayName = c.getString(idx) ?: displayName
                }
            }
            val dest = File(filesDir, "custom_alarm_audio")
            contentResolver.openInputStream(uri)?.use { input ->
                dest.outputStream().use { output -> input.copyTo(output) }
            }
            DapurPrefs.setAlarmAudio(this, dest.absolutePath, displayName)
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (::webView.isInitialized && webView.canGoBack()) {
            webView.goBack()
        } else {
            super.onBackPressed()
        }
    }

    private fun requestNotifPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                ActivityCompat.requestPermissions(
                    this,
                    arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                    NOTIF_PERM_REQ
                )
            }
        }
    }

    private fun hasNotificationListenerAccess(): Boolean {
        val enabled = Settings.Secure.getString(contentResolver, "enabled_notification_listeners") ?: return false
        val expected = ComponentName(this, DapurNotificationListener::class.java).flattenToString()
        return enabled.contains(expected)
    }

    private fun guessMime(path: String): String = when {
        path.endsWith(".html") -> "text/html"
        path.endsWith(".css") -> "text/css"
        path.endsWith(".js") -> "application/javascript"
        path.endsWith(".json") || path.endsWith(".webmanifest") -> "application/json"
        path.endsWith(".png") -> "image/png"
        path.endsWith(".svg") -> "image/svg+xml"
        else -> "application/octet-stream"
    }

    inner class DapurNativeBridge {
        @JavascriptInterface
        fun syncConfig(json: String) {
            DapurPrefs.syncFromWebJson(this@MainActivity, json)
        }

        @JavascriptInterface
        fun hasNotificationAccess(): Boolean = hasNotificationListenerAccess()

        @JavascriptInterface
        fun openNotificationAccessSettings() {
            runOnUiThread {
                runCatching {
                    startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
                }
            }
        }

        @JavascriptInterface
        fun consumePendingChat(): String = DapurPrefs.consumePendingChat(this@MainActivity)

        @JavascriptInterface
        fun consumePendingMarketJson(): String = DapurPrefs.consumePendingMarketSnapshots(this@MainActivity)

        @JavascriptInterface
        fun consumeSeedJson(): String {
            val seedFile = File(filesDir, "seed_state.json")
            if (!seedFile.exists()) return ""
            return runCatching {
                val txt = seedFile.readText()
                seedFile.delete()
                txt
            }.getOrDefault("")
        }

        @JavascriptInterface
        fun getAlarmAudioName(): String = DapurPrefs.getAlarmAudioName(this@MainActivity)

        @JavascriptInterface
        fun pickAlarmAudio() {
            runOnUiThread {
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "audio/*"
                }
                runCatching { startActivityForResult(intent, ALARM_AUDIO_REQ) }
            }
        }

        @JavascriptInterface
        fun clearAlarmAudio() {
            runCatching { File(filesDir, "custom_alarm_audio").delete() }
            DapurPrefs.clearAlarmAudio(this@MainActivity)
        }

        @JavascriptInterface
        fun readClipboard(): String {
            return runCatching {
                val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                val clip = cm.primaryClip
                if (clip != null && clip.itemCount > 0) {
                    clip.getItemAt(0).coerceToText(this@MainActivity)?.toString().orEmpty()
                } else {
                    ""
                }
            }.getOrDefault("")
        }

        @JavascriptInterface
        fun writeClipboard(text: String) {
            runCatching {
                val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                cm.setPrimaryClip(ClipData.newPlainText("Dapur Calc", text))
            }
        }

        @JavascriptInterface
        fun testAlarm(sampleChat: String) {
            val sample = sampleChat.ifBlank {
                "10500 + 250 = 20/12\n8800 + 200 = 18/12\n9300 + 200 = 15/12"
            }
            val i = Intent(this@MainActivity, DapurAlarmService::class.java).apply {
                action = DapurAlarmService.ACTION_START_ALARM
                putExtra(DapurAlarmService.EXTRA_RAW_CHAT, sample)
                putExtra(DapurAlarmService.EXTRA_SOURCE, "Tes Alarm Dapur")
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(i)
            } else {
                startService(i)
            }
        }
    }
}
