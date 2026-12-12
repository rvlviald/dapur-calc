package com.dapurcalc.app

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import java.text.NumberFormat
import java.util.Locale

/**
 * Full-screen lockscreen-capable investment slot alarm modeled on Wolf Habit's BedtimeAlarmActivity,
 * styled in Vault App's quiet dark graphite/platinum palette (#0C0D0F / #15171A / #D9DDE3).
 */
class DapurAlarmActivity : Activity() {

    private val nf = NumberFormat.getInstance(Locale("id", "ID"))

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                    WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON or
                    WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
            )
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        val rawChat = intent.getStringExtra(DapurAlarmService.EXTRA_RAW_CHAT).orEmpty()
        val source = intent.getStringExtra(DapurAlarmService.EXTRA_SOURCE).orEmpty().ifBlank { "Dapur Group" }

        val unit = DapurPrefs.getUnit(this)
        val rec = DapurOfferParser.recommend(
            rawText = rawChat,
            uangGue = DapurPrefs.getUangGue(this),
            saldoBandar = DapurPrefs.getSaldoBandar(this),
            myTag = DapurPrefs.getMyTag(this),
            minApr = if (DapurPrefs.isMinAprEnabled(this)) DapurPrefs.getMinAprValue(this) else 0.0,
            holdAmount = DapurPrefs.getHoldAmount(this),
            holdDeadlineStr = DapurPrefs.getHoldDeadline(this)
        )

        setContentView(buildVaultAlarmView(source, rec, unit))
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    private fun fmtRp(raw: Int, unit: Int): String = "Rp ${nf.format(raw.toLong() * unit)}"

    private fun aprColor(apr: Double): Int = when {
        apr >= 150.0 -> Color.parseColor("#10B981")
        apr >= 120.0 -> Color.parseColor("#4ADE80")
        apr >= 105.0 -> Color.parseColor("#FBBF24")
        else -> Color.parseColor("#F87171")
    }

    private fun cardBg(fillHex: String = "#15171A", borderHex: String = "#25292E", radiusDp: Int = 18): GradientDrawable =
        GradientDrawable().apply {
            setColor(Color.parseColor(fillHex))
            setStroke(dp(1), Color.parseColor(borderHex))
            cornerRadius = dp(radiusDp).toFloat()
        }

    private fun buildVaultAlarmView(source: String, rec: BatchRecommendation, unit: Int): LinearLayout {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#0C0D0F"))
            setPadding(dp(20), dp(42), dp(20), dp(28))
        }

        // Top badge
        val badge = TextView(this).apply {
            text = "SLOT DAPUR BARU · ${source.uppercase()}"
            setTextColor(Color.parseColor("#34D399"))
            textSize = 12f
            typeface = Typeface.MONOSPACE
            letterSpacing = 0.08f
        }
        root.addView(badge)

        val title = TextView(this).apply {
            text = "${rec.allOffers.count { it.available }} Dapur Tersedia"
            setTextColor(Color.parseColor("#ECEDEF"))
            textSize = 26f
            setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
            setPadding(0, dp(6), 0, dp(14))
        }
        root.addView(title)

        // Headline Summary Card (Vault FigureStrip style)
        val summaryCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = cardBg()
            setPadding(dp(16), dp(14), dp(16), dp(14))
        }
        val avgMonthly = rec.avgApr / 12.0
        val summaryHeadline = TextView(this).apply {
            text = "Rekomendasi (${rec.recommended.size} dapur) · ${String.format(Locale.US, "%.1f", rec.avgApr)}%/thn (${String.format(Locale.US, "%.1f", avgMonthly)}%/bln)"
            setTextColor(Color.parseColor("#ECEDEF"))
            textSize = 14f
            typeface = Typeface.MONOSPACE
        }
        val summaryMeta = TextView(this).apply {
            text = "Modal: ${fmtRp(rec.totalModal, unit)} · Profit: +${fmtRp(rec.totalProfit, unit)}\nTopup Bandar: ${if (rec.topup > 0) fmtRp(rec.topup, unit) else "Tidak perlu topup"}"
            setTextColor(Color.parseColor("#A3A8AF"))
            textSize = 13f
            typeface = Typeface.MONOSPACE
            setPadding(0, dp(6), 0, 0)
        }
        summaryCard.addView(summaryHeadline)
        summaryCard.addView(summaryMeta)
        root.addView(summaryCard, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = dp(14) })

        // Recommended Slots Scroll List
        val scroll = ScrollView(this)
        val listWrap = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val toShow = rec.recommended.ifEmpty { rec.allOffers.filter { it.available }.sortedByDescending { it.apr } }
        for (o in toShow) {
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                background = cardBg("#15171A", "#25292E", 14)
                setPadding(dp(14), dp(12), dp(14), dp(12))
            }
            val left = TextView(this).apply {
                text = "${fmtRp(o.modal, unit)}  +${fmtRp(o.profit, unit)}\nCair ${o.cairDate.dayOfMonth}/${o.cairDate.monthValue} · ${o.tenor} hr"
                setTextColor(Color.parseColor("#ECEDEF"))
                textSize = 13f
                typeface = Typeface.MONOSPACE
            }
            val right = TextView(this).apply {
                text = "${String.format(Locale.US, "%.1f", o.apr)}%/thn\n${String.format(Locale.US, "%.1f", o.apr / 12.0)}%/bln"
                setTextColor(aprColor(o.apr))
                textSize = 13f
                typeface = Typeface.MONOSPACE
                gravity = Gravity.END
            }
            row.addView(left, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            row.addView(right)
            listWrap.addView(row, LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(8) })
        }
        scroll.addView(listWrap)
        root.addView(scroll, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            0,
            1f
        ).apply { bottomMargin = dp(16) })

        // Action 1: Primary — Copy Reply & Open WhatsApp
        val btnWa = Button(this).apply {
            text = "Copy Balasan & Buka WA"
            isAllCaps = false
            textSize = 15f
            setTextColor(Color.parseColor("#07110B"))
            setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
            background = cardBg("#D9DDE3", "#D9DDE3", 12)
            setPadding(dp(16), dp(14), dp(16), dp(14))
            setOnClickListener {
                stopAlarm()
                val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                cm.setPrimaryClip(ClipData.newPlainText("Dapur Reply", rec.replyText))
                Toast.makeText(this@DapurAlarmActivity, "Balasan tersalin — membuka WhatsApp", Toast.LENGTH_SHORT).show()
                val launchWa = packageManager.getLaunchIntentForPackage("com.whatsapp")
                    ?: Intent(Intent.ACTION_VIEW, Uri.parse("https://wa.me/?text=${Uri.encode(rec.replyText)}"))
                runCatching { startActivity(launchWa) }
                finish()
            }
        }
        root.addView(btnWa, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = dp(10) })

        // Action 2: Open in Dapur Calc (pre-filled)
        val btnApp = Button(this).apply {
            text = "Buka di Dapur Calc"
            isAllCaps = false
            textSize = 14f
            setTextColor(Color.parseColor("#ECEDEF"))
            background = cardBg("#1C1F23", "#32373E", 12)
            setPadding(dp(16), dp(12), dp(16), dp(12))
            setOnClickListener {
                stopAlarm()
                DapurPrefs.savePendingChat(this@DapurAlarmActivity, rec.rawText)
                startActivity(Intent(this@DapurAlarmActivity, MainActivity::class.java).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                })
                finish()
            }
        }
        root.addView(btnApp, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = dp(10) })

        // Action 3: Dismiss Alarm
        val btnDismiss = Button(this).apply {
            text = "Matikan Alarm"
            isAllCaps = false
            textSize = 14f
            setTextColor(Color.parseColor("#F87171"))
            background = cardBg("#0C0D0F", "#522525", 12)
            setPadding(dp(16), dp(12), dp(16), dp(12))
            setOnClickListener {
                stopAlarm()
                finish()
            }
        }
        root.addView(btnDismiss, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        ))

        return root
    }

    private fun stopAlarm() {
        startService(Intent(this, DapurAlarmService::class.java).apply {
            action = DapurAlarmService.ACTION_STOP_ALARM
        })
    }
}
