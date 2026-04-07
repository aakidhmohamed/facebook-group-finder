/**
 * utils.js — Shared Utilities
 *
 * Centralized configuration, validation, CSV generation,
 * and logging for the FB Group Finder extension.
 */

// ─── Configuration ───────────────────────────────────────────────
const CONFIG = Object.freeze({
    // Search limits
    MAX_RESULTS_PER_KEYWORD: { min: 1, max: 100, default: 15 },
    SCROLL_COUNT: { min: 3, max: 15, default: 7 },
    DELAY_BETWEEN_KEYWORDS: { min: 1, max: 30, default: 4 },
    DELAY_BETWEEN_SCROLLS: { min: 500, max: 5000, default: 1500 },
    SCROLL_JITTER: { min: 0, max: 2000, default: 1800 },
    PAGE_LOAD_TIMEOUT: 35000,
    PAGE_SETTLE_DELAY: 3000,

    // Rate limiting
    MAX_CONCURRENT_TABS: 3,
    MIN_DELAY_BETWEEN_TABS: 2000,

    // Retry logic
    MAX_RETRIES: 2,
    RETRY_DELAY: 5000,

    // UI
    POLL_INTERVAL: 1000,
    MAX_DISPLAY_NAME_LENGTH: 32,

    // CSV
    CSV_FILENAME: "group_leads.csv",
    CSV_BOM: "\uFEFF",

    // Facebook
    FACEBOOK_SEARCH_URL: "https://www.facebook.com/search/groups/",
    SKIP_SLUGS: Object.freeze([
        "feed", "discover", "notifications", "joins",
        "create", "search", "your_groups", "suggested",
    ]),

    // Noise patterns for filtering
    NOISE_PATTERNS: Object.freeze([
        /\bunread\b/i,
        /\bmark as read\b/i,
        /\bmentioned you\b/i,
        /\breacted to\b/i,
        /\blikes? your\b/i,
        /\bcommented on\b/i,
        /\breplied to\b/i,
        /\bwelcome to\b/i,
        /\bnow you can post\b/i,
        /\byou and others\b/i,
        /\ban admin changed\b/i,
        /\d+\s*reactions?\b/i,
        /\d+[hmd]\s*$/,
        /\b\d+[hmd]\b·/,
    ]),

    // DOM traversal
    MAX_DOM_WALK_DEPTH: 10,
    MIN_CARD_HEIGHT: 60,
    MIN_CARD_CHILDREN: 2,

    // Group name
    MIN_GROUP_NAME_LENGTH: 2,
    MAX_GROUP_NAME_LENGTH: 200,
    MIN_KEYWORD_TOKEN_LENGTH: 3,
});

// ─── Validation ──────────────────────────────────────────────────

/**
 * Validate and sanitize keywords input
 */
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

    // Sanitize: remove potentially dangerous characters
    const sanitized = keywords.map((k) =>
        k.replace(/[<>]/g, "").substring(0, 200)
    );

    return { valid: true, keywords: sanitized };
}

/**
 * Validate numeric input with bounds
 */
function validateNumber(value, config) {
    const num = Number(value);
    if (isNaN(num)) return config.default;
    return Math.max(config.min, Math.min(config.max, num));
}

// ─── CSV Generation ──────────────────────────────────────────────

/**
 * Escape a value for CSV (RFC 4180 compliant + formula injection protection)
 */
function escapeCSV(val) {
    if (val == null) return '""';
    const s = String(val).trim();

    // Formula injection protection: escape leading characters
    if (/^[=+\-@]/.test(s)) {
        return `"${s}"`;
    }

    // Standard CSV escaping
    if (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")) {
        return `"${s.replace(/"/g, '""')}"`;
    }

    return s;
}

/**
 * Convert array of objects to CSV string
 */
function toCSV(data, headers) {
    if (!data || data.length === 0) return "";

    const headerRow = headers.join(",");
    const dataRows = data.map((row) =>
        headers.map((h) => escapeCSV(row[h])).join(",")
    );

    return CONFIG.CSV_BOM + headerRow + "\n" + dataRows.join("\n");
}

/**
 * Standard headers for group results
 */
const CSV_HEADERS = ["Keyword", "Group Name", "Group URL", "Member Count", "Privacy Status"];

// ─── Logging ─────────────────────────────────────────────────────

const LogLevel = Object.freeze({
    DEBUG: 0,
    INFO: 1,
    WARN: 2,
    ERROR: 3,
});

let currentLogLevel = LogLevel.INFO;

function log(level, message, data = null) {
    if (level < currentLogLevel) return;

    const timestamp = new Date().toISOString();
    const prefix = `[FB Group Finder ${timestamp}]`;

    switch (level) {
        case LogLevel.DEBUG:
            console.debug(prefix, message, data ?? "");
            break;
        case LogLevel.INFO:
            console.info(prefix, message, data ?? "");
            break;
        case LogLevel.WARN:
            console.warn(prefix, message, data ?? "");
            break;
        case LogLevel.ERROR:
            console.error(prefix, message, data ?? "");
            break;
    }
}

function logInfo(message, data) { log(LogLevel.INFO, message, data); }
function logWarn(message, data) { log(LogLevel.WARN, message, data); }
function logError(message, data) { log(LogLevel.ERROR, message, data); }
function logDebug(message, data) { log(LogLevel.DEBUG, message, data); }

// ─── Error Handling ──────────────────────────────────────────────

/**
 * Custom error class for search operations
 */
class SearchError extends Error {
    constructor(message, code = "UNKNOWN", retryable = true) {
        super(message);
        this.name = "SearchError";
        this.code = code;
        this.retryable = retryable;
        this.timestamp = Date.now();
    }
}

/**
 * Retry an async operation with exponential backoff
 */
async function withRetry(fn, maxRetries = CONFIG.MAX_RETRIES, baseDelay = CONFIG.RETRY_DELAY) {
    let lastError;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            return await fn();
        } catch (error) {
            lastError = error;
            const isRetryable = !(error instanceof SearchError) || error.retryable;

            if (!isRetryable || attempt === maxRetries) {
                throw error;
            }

            const delay = baseDelay * Math.pow(2, attempt);
            logWarn(`Retry attempt ${attempt + 1}/${maxRetries} after ${delay}ms`, error.message);
            await sleep(delay);
        }
    }

    throw lastError;
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── Random Delay ────────────────────────────────────────────────

function randomDelay(min, max) {
    const delay = min + Math.random() * (max - min);
    return sleep(delay);
}

// ─── Text Parsing ────────────────────────────────────────────────

function isNotificationText(text) {
    if (!text) return false;
    return CONFIG.NOISE_PATTERNS.some((pat) => pat.test(text));
}

function parseMemberCount(text) {
    if (!text) return "N/A";

    const patterns = [
        /([\d,.]+\s*[KMB])\s*members?/i,
        /([\d,]+)\s*members?/i,
        /([\d,.]+\s*[KMB])\s*total members?/i,
    ];

    for (const pat of patterns) {
        const match = text.match(pat);
        if (match) {
            return match[1].trim() + " members";
        }
    }

    return "N/A";
}

function parsePrivacy(text) {
    if (!text) return "Unknown";
    const lower = text.toLowerCase();

    if (lower.includes("public group") || lower.includes("public")) {
        return "Public";
    }
    if (lower.includes("private group") || lower.includes("private")) {
        return "Private";
    }
    return "Unknown";
}

function extractKeywordTokens(keyword) {
    return keyword
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w.length >= CONFIG.MIN_KEYWORD_TOKEN_LENGTH);
}

function truncate(str, maxLen) {
    if (!str || str.length <= maxLen) return str || "";
    return str.substring(0, maxLen) + "…";
}

// ─── Exports ─────────────────────────────────────────────────────

if (typeof module !== "undefined" && module.exports) {
    module.exports = {
        CONFIG,
        CSV_HEADERS,
        validateKeywords,
        validateNumber,
        escapeCSV,
        toCSV,
        LogLevel,
        logInfo,
        logWarn,
        logError,
        logDebug,
        SearchError,
        withRetry,
        sleep,
        randomDelay,
        isNotificationText,
        parseMemberCount,
        parsePrivacy,
        extractKeywordTokens,
        truncate,
    };
}
