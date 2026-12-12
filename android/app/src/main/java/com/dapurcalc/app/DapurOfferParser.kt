package com.dapurcalc.app

import org.json.JSONObject
import java.time.DayOfWeek
import java.time.LocalDate
import java.time.temporal.ChronoUnit
import kotlin.math.max

data class ParsedOffer(
    val lineIndex: Int,
    val rawLine: String,
    val modal: Int,
    val profit: Int,
    val cairDate: LocalDate,
    val effectiveCairDate: LocalDate,
    val tenor: Int,
    val apr: Double,
    val profitPerDay: Double,
    val available: Boolean,
    val isWeird: Boolean
)

data class BatchRecommendation(
    val rawText: String,
    val allOffers: List<ParsedOffer>,
    val recommended: List<ParsedOffer>,
    val totalModal: Int,
    val totalProfit: Int,
    val avgApr: Double,
    val topup: Int,
    val replyText: String
)

object DapurOfferParser {
    private val OFFER_RE = Regex("""^\s*(\d{4,6})\s*\+\s*(\d{2,5})\s*=\s*(.+?)\s*$""")
    private val RECAP_LINE_RE = Regex("""^\d{1,2}/\d{1,2}\s*=""")
    private val DATE_DM_RE = Regex("""^(\d{1,2})/(\d{1,2})(.*)$""")
    private val WEEKDAY_RE = Regex("""^(senin|selasa|rabu|kamis|jum'?at|sabtu|minggu|ahad)(?=$|[^a-zA-Z])(.*)$""", RegexOption.IGNORE_CASE)

    private val WEEKDAYS = mapOf(
        "senin" to DayOfWeek.MONDAY,
        "selasa" to DayOfWeek.TUESDAY,
        "rabu" to DayOfWeek.WEDNESDAY,
        "kamis" to DayOfWeek.THURSDAY,
        "jumat" to DayOfWeek.FRIDAY,
        "jum'at" to DayOfWeek.FRIDAY,
        "sabtu" to DayOfWeek.SATURDAY,
        "minggu" to DayOfWeek.SUNDAY,
        "ahad" to DayOfWeek.SUNDAY
    )

    private fun nextBusinessDay(d: LocalDate): LocalDate = when (d.dayOfWeek) {
        DayOfWeek.SATURDAY -> d.plusDays(2)
        DayOfWeek.SUNDAY -> d.plusDays(1)
        else -> d
    }

    private fun resolveDayMonth(day: Int, month: Int, today: LocalDate): LocalDate? {
        for (offset in 0..2) {
            val candidate = runCatching { LocalDate.of(today.year + offset, month, day) }.getOrNull()
            if (candidate != null && !candidate.isBefore(today)) return candidate
        }
        return null
    }

    private fun resolveWeekday(word: String, today: LocalDate): LocalDate? {
        val target = WEEKDAYS[word.lowercase()] ?: return null
        var diff = (target.value - today.dayOfWeek.value + 7) % 7
        if (diff == 0) diff = 7
        return today.plusDays(diff.toLong())
    }

    fun parseOffers(rawText: String, today: LocalDate = LocalDate.now()): List<ParsedOffer> {
        if (rawText.contains("rekapan", ignoreCase = true)) return emptyList()
        val lines = rawText.split("\n")
        val out = mutableListOf<ParsedOffer>()

        for ((idx, rawLine) in lines.withIndex()) {
            val trimmed = rawLine.trim()
            if (trimmed.isEmpty() || RECAP_LINE_RE.containsMatchIn(trimmed)) continue
            val m = OFFER_RE.matchEntire(trimmed) ?: continue

            val modal = m.groupValues[1].toIntOrNull() ?: continue
            val profit = m.groupValues[2].toIntOrNull() ?: continue
            val rhs = m.groupValues[3].trim()

            var cairDate: LocalDate? = null
            var rest = ""

            val dm = DATE_DM_RE.matchEntire(rhs)
            if (dm != null) {
                val d = dm.groupValues[1].toIntOrNull() ?: continue
                val mo = dm.groupValues[2].toIntOrNull() ?: continue
                cairDate = resolveDayMonth(d, mo, today)
                rest = dm.groupValues[3]
            } else {
                val wd = WEEKDAY_RE.matchEntire(rhs) ?: continue
                cairDate = resolveWeekday(wd.groupValues[1], today)
                rest = wd.groupValues[2]
            }
            if (cairDate == null) continue

            val cleanedRest = rest.replace(Regex("""[^\p{L}\p{N}]"""), "").trim()
            val available = cleanedRest.isEmpty()
            val tenor = max(1, ChronoUnit.DAYS.between(today, cairDate).toInt())
            val yieldRatio = if (modal > 0) profit.toDouble() / modal else 0.0
            val apr = if (modal > 0) (yieldRatio / tenor) * 365.0 * 100.0 else 0.0
            val isWeird = modal <= 0 || profit <= 0 || yieldRatio < 0.01 || yieldRatio > 0.06

            out.add(
                ParsedOffer(
                    lineIndex = idx,
                    rawLine = rawLine,
                    modal = modal,
                    profit = profit,
                    cairDate = cairDate,
                    effectiveCairDate = nextBusinessDay(cairDate),
                    tenor = tenor,
                    apr = apr,
                    profitPerDay = profit.toDouble() / tenor,
                    available = available,
                    isWeird = isWeird
                )
            )
        }
        return out
    }

    fun toMarketSnapshots(offers: List<ParsedOffer>, today: LocalDate = LocalDate.now()): List<JSONObject> {
        val dateStr = today.toString()
        return offers.filter { !it.isWeird && it.apr in 20.0..600.0 }.map { o ->
            JSONObject().apply {
                put("date", dateStr)
                put("modal", o.modal)
                put("profit", o.profit)
                put("cairDate", o.cairDate.toString())
                put("tenor", o.tenor)
                put("apr", kotlin.math.round(o.apr * 100.0) / 100.0)
            }
        }
    }

    fun recommend(
        rawText: String,
        uangGue: Int,
        saldoBandar: Int,
        myTag: String,
        minApr: Double,
        holdAmount: Int,
        holdDeadlineStr: String,
        today: LocalDate = LocalDate.now()
    ): BatchRecommendation {
        val all = parseOffers(rawText, today)
        val capacity = max(0, uangGue + saldoBandar)
        val holdDeadline = runCatching {
            if (holdDeadlineStr.isNotBlank()) LocalDate.parse(holdDeadlineStr) else null
        }.getOrNull()
        val hasHold = holdAmount > 0 && holdDeadline != null
        val maxLong = if (hasHold) max(0, capacity - holdAmount) else capacity

        val eligible = all.filter { o ->
            o.available && !o.isWeird && (minApr <= 0.0 || o.apr >= minApr)
        }.sortedByDescending { it.apr }

        // If user hasn't entered capital yet (capacity == 0), highlight top APR offers anyway
        val chosen = mutableListOf<ParsedOffer>()
        if (capacity <= 0) {
            chosen.addAll(eligible.take(3))
        } else {
            var usedTotal = 0
            var usedLong = 0
            for (o in eligible) {
                val isLong = hasHold && holdDeadline != null && o.effectiveCairDate.isAfter(holdDeadline)
                if (usedTotal + o.modal <= capacity && (!isLong || usedLong + o.modal <= maxLong)) {
                    chosen.add(o)
                    usedTotal += o.modal
                    if (isLong) usedLong += o.modal
                }
            }
        }

        val totalModal = chosen.sumOf { it.modal }
        val totalProfit = chosen.sumOf { it.profit }
        val aprNum = chosen.sumOf { it.apr * it.modal * it.tenor }
        val aprDen = chosen.sumOf { it.modal.toDouble() * it.tenor }
        val avgApr = if (aprDen > 0) aprNum / aprDen else 0.0
        val topup = max(0, totalModal - saldoBandar)

        val chosenIdx = chosen.map { it.lineIndex }.toSet()
        val tag = myTag.trim().ifEmpty { "vivi" }
        val replyText = rawText.split("\n").mapIndexed { idx, line ->
            if (idx in chosenIdx) "${line.trimEnd('\r')} $tag" else line
        }.joinToString("\n")

        return BatchRecommendation(
            rawText = rawText,
            allOffers = all,
            recommended = chosen,
            totalModal = totalModal,
            totalProfit = totalProfit,
            avgApr = avgApr,
            topup = topup,
            replyText = replyText
        )
    }
}
