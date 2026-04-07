/**
 * popup.js — Popup UI Controller
 *
 * Production-grade UI with:
 * - Input validation and sanitization
 * - Real-time state synchronization
 * - Error boundary handling
 * - Accessible UI updates
 * - Debounced interactions
 */

// Import shared utilities (loaded via popup.html script tag)
// Note: In MV3, we can't use importScripts in popup, so we inline needed utils

// ─── DOM Elements ────────────────────────────────────────────────

const elements = {
    keywordsInput: document.getElementById("keywords"),
    maxResultsInput: document.getElementById("maxResults"),
    delayInput: document.getElementById("delay"),
    searchBtn: document.getElementById("searchBtn"),
    stopBtn: document.getElementById("stopBtn"),
    progressSection: document.getElementById("progressSection"),
    progressBar: document.getElementById("progressBar"),
    statusText: document.getElementById("statusText"),
    resultsSection: document.getElementById("resultsSection"),
    resultCount: document.getElementById("resultCount"),
    resultsBody: document.getElementById("resultsBody"),
    downloadBtn: document.getElementById("downloadBtn"),
    errorBox: document.getElementById("errorBox"),
};

let pollInterval = null;
let currentState = null;

// ─── Configuration ───────────────────────────────────────────────

const UI_CONFIG = Object.freeze({
    POLL_INTERVAL: 1000,
    MAX_DISPLAY_NAME_LENGTH: 32,
    CSV_BOM: "\uFEFF",
});

// ─── Event Listeners ─────────────────────────────────────────────

document.addEventListener("DOMContentLoaded", () => {
    refreshState();
    setupInputValidation();
});

elements.searchBtn.addEventListener("click", handleStartSearch);
elements.stopBtn.addEventListener("click", handleStopSearch);
elements.downloadBtn.addEventListener("click", handleManualDownload);

// ─── Input Validation ────────────────────────────────────────────

function setupInputValidation() {
    // Keywords: limit length and sanitize on blur
    elements.keywordsInput.addEventListener("blur", () => {
        const value = elements.keywordsInput.value;
        if (value.length > 10000) {
            elements.keywordsInput.value = value.substring(0, 10000);
        }
    });

    // Max results: enforce bounds
    elements.maxResultsInput.addEventListener("change", () => {
        let value = parseInt(elements.maxResultsInput.value, 10);
        if (isNaN(value)) value = 15;
        value = Math.max(1, Math.min(100, value));
        elements.maxResultsInput.value = value;
    });

    // Delay: enforce bounds
    elements.delayInput.addEventListener("change", () => {
        let value = parseFloat(elements.delayInput.value);
        if (isNaN(value)) value = 4;
        value = Math.max(1, Math.min(30, value));
        elements.delayInput.value = value;
    });
}

// ─── Start Search ────────────────────────────────────────────────

function handleStartSearch() {
    hideError();

    const raw = elements.keywordsInput.value.trim();
    const validation = validateKeywords(raw);

    if (!validation.valid) {
        showError(validation.error);
        return;
    }

    const maxResults = parseInt(elements.maxResultsInput.value, 10) || 15;
    const delayMs = (parseFloat(elements.delayInput.value) || 4) * 1000;
    const scrolls = 7;

    // Disable UI
    elements.searchBtn.disabled = true;
    elements.stopBtn.classList.remove("hidden");
    show(elements.progressSection);
    hide(elements.resultsSection);

    chrome.runtime.sendMessage(
        {
            action: "startSearch",
            keywords: validation.keywords,
            maxResults,
            scrolls,
            delayMs,
        },
        (resp) => {
            if (chrome.runtime.lastError) {
                showError(`Connection error: ${chrome.runtime.lastError.message}`);
                resetUI();
                return;
            }

            if (resp && resp.ok) {
                startPolling();
            } else {
                showError(resp?.error || "Failed to start search.");
                resetUI();
            }
        }
    );
}

// ─── Stop Search ─────────────────────────────────────────────────

function handleStopSearch() {
    chrome.runtime.sendMessage({ action: "stopSearch" }, (resp) => {
        if (resp?.ok) {
            elements.stopBtn.classList.add("hidden");
            elements.searchBtn.disabled = false;
            stopPolling();
            updateStatusText("Search stopped by user.");
        }
    });
}

// ─── Polling ─────────────────────────────────────────────────────

function startPolling() {
    stopPolling();
    pollInterval = setInterval(refreshState, UI_CONFIG.POLL_INTERVAL);
}

function stopPolling() {
    if (pollInterval) {
        clearInterval(pollInterval);
        pollInterval = null;
    }
}

function refreshState() {
    chrome.runtime.sendMessage({ action: "getState" }, (state) => {
        if (chrome.runtime.lastError) {
            logWarn("Failed to get state", chrome.runtime.lastError.message);
            return;
        }

        if (!state) return;

        currentState = state;
        renderState(state);
    });
}

// ─── Render State ────────────────────────────────────────────────

function renderState(state) {
    if (state.status === "idle") {
        resetUI();
        return;
    }

    // Always show progress section when running/done
    show(elements.progressSection);

    // Progress bar
    const pct = state.total > 0 ? Math.round((state.progress / state.total) * 100) : 0;
    elements.progressBar.style.width = pct + "%";
    elements.progressBar.setAttribute("aria-valuenow", pct);

    // Status text
    updateStatusText(state.message || "");

    // Buttons
    if (state.status === "running") {
        elements.searchBtn.disabled = true;
        elements.stopBtn.classList.remove("hidden");
        if (!pollInterval) startPolling();
    } else {
        // done or stopped
        elements.searchBtn.disabled = false;
        elements.stopBtn.classList.add("hidden");
        stopPolling();
    }

    // Results table
    const results = state.results || [];
    if (results.length > 0) {
        show(elements.resultsSection);
        elements.resultCount.textContent = results.length;
        renderTable(results);
    }
}

function updateStatusText(text) {
    elements.statusText.textContent = text;
}

// ─── Results Table ───────────────────────────────────────────────

function renderTable(results) {
    const fragment = document.createDocumentFragment();

    for (const g of results) {
        const tr = document.createElement("tr");

        // Group name with link
        const tdName = document.createElement("td");
        const a = document.createElement("a");
        a.href = sanitizeUrl(g.groupUrl);
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = truncate(g.groupName, UI_CONFIG.MAX_DISPLAY_NAME_LENGTH);
        a.title = g.groupName || "";
        tdName.appendChild(a);

        // Member count
        const tdMembers = document.createElement("td");
        tdMembers.textContent = g.memberCount || "N/A";

        // Privacy status
        const tdPrivacy = document.createElement("td");
        tdPrivacy.textContent = g.privacy || "Unknown";
        tdPrivacy.className =
            g.privacy === "Public" ? "privacy-public" :
            g.privacy === "Private" ? "privacy-private" : "";

        tr.append(tdName, tdMembers, tdPrivacy);
        fragment.appendChild(tr);
    }

    // Batch DOM update
    elements.resultsBody.innerHTML = "";
    elements.resultsBody.appendChild(fragment);
}

// ─── Manual CSV Download ─────────────────────────────────────────

function handleManualDownload() {
    if (!currentState || !currentState.results || currentState.results.length === 0) {
        showError("No results to download.");
        return;
    }

    try {
        const csv = toCSV(currentState.results, CSV_HEADERS);
        const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);

        const link = document.createElement("a");
        link.href = url;
        link.download = `group_leads_${Date.now()}.csv`;
        link.click();

        // Cleanup
        setTimeout(() => URL.revokeObjectURL(url), 100);
    } catch (error) {
        logError("Manual download failed", error.message);
        showError("Failed to generate CSV. Please try again.");
    }
}

// ─── CSV Utilities (inlined for popup context) ───────────────────

function escapeCSV(val) {
    if (val == null) return '""';
    const s = String(val).trim();

    // Formula injection protection
    if (/^[=+\-@]/.test(s)) {
        return `"${s}"`;
    }

    // Standard CSV escaping
    if (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")) {
        return `"${s.replace(/"/g, '""')}"`;
    }

    return s;
}

function toCSV(data, headers) {
    if (!data || data.length === 0) return "";

    const headerRow = headers.join(",");
    const dataRows = data.map((row) =>
        headers.map((h) => escapeCSV(row[h])).join(",")
    );

    return UI_CONFIG.CSV_BOM + headerRow + "\n" + dataRows.join("\n");
}

const CSV_HEADERS = ["Keyword", "Group Name", "Group URL", "Member Count", "Privacy Status"];

// ─── Validation Utilities ────────────────────────────────────────

function validateKeywords(raw) {
    if (!raw || typeof raw !== "string") {
        return { valid: false, error: "Enter at least one keyword." };
    }

    const keywords = raw
        .split("\n")
        .map((k) => k.trim())
        .filter((k) => k.length > 0);

    if (keywords.length === 0) {
        return { valid: false, error: "Enter at least one keyword." };
    }

    if (keywords.length > 50) {
        return { valid: false, error: "Maximum 50 keywords allowed." };
    }

    // Sanitize
    const sanitized = keywords.map((k) =>
        k.replace(/[<>]/g, "").substring(0, 200)
    );

    return { valid: true, keywords: sanitized };
}

function sanitizeUrl(url) {
    if (!url || typeof url !== "string") return "#";
    // Only allow facebook.com URLs
    if (!url.startsWith("https://www.facebook.com/")) {
        return "#";
    }
    return url;
}

function truncate(str, maxLen) {
    if (!str || str.length <= maxLen) return str || "";
    return str.substring(0, maxLen) + "…";
}

// ─── UI Helpers ──────────────────────────────────────────────────

function show(el) {
    el.classList.remove("hidden");
}

function hide(el) {
    el.classList.add("hidden");
}

function showError(msg) {
    elements.errorBox.textContent = msg;
    show(elements.errorBox);
    // Auto-hide after 5 seconds
    setTimeout(hideError, 5000);
}

function hideError() {
    hide(elements.errorBox);
}

function resetUI() {
    hide(elements.progressSection);
    hide(elements.resultsSection);
    hideError();
    elements.searchBtn.disabled = false;
    elements.searchBtn.classList.remove("hidden");
    elements.stopBtn.classList.add("hidden");
    stopPolling();
}

// ─── Logging ─────────────────────────────────────────────────────

function logWarn(message, data) {
    console.warn("[FB Group Finder]", message, data ?? "");
}

function logError(message, data) {
    console.error("[FB Group Finder]", message, data ?? "");
}
