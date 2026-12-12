package com.dapurcalc.app

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject

object DapurPrefs {
    private const val PREFS_NAME = "dapur_calc_native_prefs"

    private fun prefs(context: Context): SharedPreferences =
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    var alarmEnabled: Boolean
        get() = false
        set(_) {}

    fun isAlarmEnabled(context: Context): Boolean = prefs(context).getBoolean("alarmEnabled", true)
    fun getGroupFilter(context: Context): String = prefs(context).getString("groupFilter", "Dapur Group") ?: "Dapur Group"
    fun getSenderFilter(context: Context): String = prefs(context).getString("senderFilter", "Liana 54") ?: "Liana 54"
    fun getUangGue(context: Context): Int = prefs(context).getInt("uangGue", 0)
    fun getSaldoBandar(context: Context): Int = prefs(context).getInt("saldoBandar", 0)
    fun getMyTag(context: Context): String = prefs(context).getString("myTag", "reval") ?: "reval"
    fun getUnit(context: Context): Int = prefs(context).getInt("unit", 1000)
    fun getAlarmAudioPath(context: Context): String = prefs(context).getString("alarmAudioPath", "") ?: ""
    fun getAlarmAudioName(context: Context): String = prefs(context).getString("alarmAudioName", "") ?: ""

    fun setAlarmAudio(context: Context, path: String, name: String) {
        prefs(context).edit()
            .putString("alarmAudioPath", path)
            .putString("alarmAudioName", name)
            .apply()
    }

    fun clearAlarmAudio(context: Context) {
        prefs(context).edit()
            .remove("alarmAudioPath")
            .remove("alarmAudioName")
            .apply()
    }
    fun isMinAprEnabled(context: Context): Boolean = prefs(context).getBoolean("minAprEnabled", false)
    fun getMinAprValue(context: Context): Double = prefs(context).getFloat("minAprValue", 105f).toDouble()
    fun getHoldAmount(context: Context): Int = prefs(context).getInt("holdAmount", 0)
    fun getHoldDeadline(context: Context): String = prefs(context).getString("holdDeadline", "") ?: ""

    fun syncFromWebJson(context: Context, jsonStr: String) {
        runCatching {
            val obj = JSONObject(jsonStr)
            prefs(context).edit()
                .putBoolean("alarmEnabled", obj.optBoolean("alarmEnabled", true))
                .putString("groupFilter", obj.optString("groupFilter", "Dapur Group"))
                .putString("senderFilter", obj.optString("senderFilter", "Liana 54"))
                .putInt("uangGue", obj.optInt("uangGue", 0))
                .putInt("saldoBandar", obj.optInt("saldoBandar", 0))
                .putString("myTag", obj.optString("myTag", "vivi"))
                .putInt("unit", if (obj.optInt("unit", 1000) == 1) 1 else 1000)
                .putBoolean("minAprEnabled", obj.optBoolean("minAprEnabled", false))
                .putFloat("minAprValue", obj.optDouble("minAprValue", 105.0).toFloat())
                .putInt("holdAmount", obj.optInt("holdAmount", 0))
                .putString("holdDeadline", obj.optString("holdDeadline", ""))
                .apply()
        }
    }

    fun savePendingChat(context: Context, rawText: String) {
        prefs(context).edit().putString("pendingChat", rawText).apply()
    }

    fun consumePendingChat(context: Context): String {
        val p = prefs(context)
        val txt = p.getString("pendingChat", "") ?: ""
        if (txt.isNotEmpty()) {
            p.edit().remove("pendingChat").apply()
        }
        return txt
    }

    fun appendPendingMarketSnapshots(context: Context, newSnapshots: List<JSONObject>) {
        if (newSnapshots.isEmpty()) return
        val p = prefs(context)
        val existingArr = runCatching { JSONArray(p.getString("pendingMarket", "[]")) }.getOrDefault(JSONArray())
        val seen = HashSet<String>()
        for (i in 0 until existingArr.length()) {
            val o = existingArr.optJSONObject(i) ?: continue
            seen.add("${o.optString("date")}|${o.optInt("modal")}|${o.optInt("profit")}|${o.optString("cairDate")}")
        }
        for (snap in newSnapshots) {
            val key = "${snap.optString("date")}|${snap.optInt("modal")}|${snap.optInt("profit")}|${snap.optString("cairDate")}"
            if (seen.add(key)) {
                existingArr.put(snap)
            }
        }
        p.edit().putString("pendingMarket", existingArr.toString()).apply()
    }

    fun consumePendingMarketSnapshots(context: Context): String {
        val p = prefs(context)
        val raw = p.getString("pendingMarket", "[]") ?: "[]"
        if (raw != "[]") {
            p.edit().putString("pendingMarket", "[]").apply()
        }
        return raw
    }

    fun isDuplicateAlert(context: Context, hash: String): Boolean {
        val p = prefs(context)
        val lastHash = p.getString("lastAlertHash", "")
        val lastTime = p.getLong("lastAlertTime", 0L)
        val now = System.currentTimeMillis()
        if (hash == lastHash && now - lastTime < 10 * 60 * 1000L) {
            return true
        }
        p.edit().putString("lastAlertHash", hash).putLong("lastAlertTime", now).apply()
        return false
    }
}
