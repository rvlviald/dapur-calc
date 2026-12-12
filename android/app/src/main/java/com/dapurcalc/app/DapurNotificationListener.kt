package com.dapurcalc.app

import android.app.Notification
import android.content.Intent
import android.os.Build
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationCompat

class DapurNotificationListener : NotificationListenerService() {

    private val waPackages = setOf("com.whatsapp", "com.whatsapp.w4b")

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn == null || sbn.packageName !in waPackages) return
        val notif = sbn.notification ?: return
        val extras = notif.extras ?: return

        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString().orEmpty()
        val convTitle = extras.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE)?.toString().orEmpty()
        val bigText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString().orEmpty()
        val text = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString().orEmpty()

        val groupFilter = DapurPrefs.getGroupFilter(this).trim()
        val senderFilter = DapurPrefs.getSenderFilter(this).trim()

        // Match group name (in title or conversationTitle)
        val headerCombined = "$convTitle $title"
        if (groupFilter.isNotEmpty() && !headerCombined.contains(groupFilter, ignoreCase = true)) {
            return
        }

        // Extract latest message text (MessagingStyle if present, otherwise bigText / text)
        val messagingStyle = NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(notif)
        val candidateTexts = mutableListOf<Pair<String, String>>() // (sender, body)
        if (messagingStyle != null && messagingStyle.messages.isNotEmpty()) {
            for (msg in messagingStyle.messages.takeLast(3)) {
                val sender = msg.person?.name?.toString().orEmpty()
                val body = msg.text?.toString().orEmpty()
                if (body.isNotBlank()) candidateTexts.add(sender to body)
            }
        } else {
            val body = bigText.ifBlank { text }
            if (body.isNotBlank()) candidateTexts.add(title to body)
        }

        for ((sender, body) in candidateTexts.reversed()) {
            if (senderFilter.isNotEmpty()) {
                val senderCombined = "$sender $title"
                if (!senderCombined.contains(senderFilter, ignoreCase = true)) continue
            }

            val offers = DapurOfferParser.parseOffers(body)
            if (offers.size < 2) continue

            // Always capture market snapshots automatically (no manual WA export needed!)
            val snaps = DapurOfferParser.toMarketSnapshots(offers)
            DapurPrefs.appendPendingMarketSnapshots(this, snaps)

            val availableOffers = offers.filter { it.available && !it.isWeird }
            if (availableOffers.isEmpty()) continue

            if (!DapurPrefs.isAlarmEnabled(this)) continue

            // Respect Min APR filter if enabled
            if (DapurPrefs.isMinAprEnabled(this)) {
                val minApr = DapurPrefs.getMinAprValue(this)
                if (availableOffers.none { it.apr >= minApr }) continue
            }

            val contentHash = body.trim().hashCode().toString()
            if (DapurPrefs.isDuplicateAlert(this, contentHash)) return

            DapurPrefs.savePendingChat(this, body)

            val alarmIntent = Intent(this, DapurAlarmService::class.java).apply {
                action = DapurAlarmService.ACTION_START_ALARM
                putExtra(DapurAlarmService.EXTRA_RAW_CHAT, body)
                putExtra(DapurAlarmService.EXTRA_SOURCE, convTitle.ifBlank { title })
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(alarmIntent)
            } else {
                startService(alarmIntent)
            }
            return
        }
    }
}
