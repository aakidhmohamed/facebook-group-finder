/**
 * background.js — Service Worker (Manifest V3)
 *
 * Production-grade orchestration logic with:
 * - Rate limiting and queue management
 * - Proper resource cleanup
 * - Retry mechanism with exponential backoff
 * - Centralized error handling
 * - Scalable concurrent tab management
 */

// Import shared utilities
importScripts("utils.js");

// ─── State Management ────────────────────────────────────────────

class SearchManager {
    constructor() {
        this.isRunning = false;
        this.shouldStop = false;
        this.activeTabs = new Set();
        this.stateQueue = [];
        this.isProcessingQueue = false;
    }

    /**
     * Queue-based state persistence to prevent race conditions
     */
    async saveState(state) {
        this.stateQueue.push(state);
        if (!this.isProcessingQueue) {
            await this.processStateQueue();
        }
    }

    async processStateQueue() {
        this.isProcessingQueue = true;

        while (this.stateQueue.length > 0) {
            const state = this.stateQueue.shift();
            try {
                await chrome.storage.local.set({ searchState: state });
            } catch (error) {
                logError("Failed to save state", error.message);
            }
        }

        this.isProcessingQueue = false;
    }

    /**
     * Stop the current search gracefully
     */
    stop() {
        this.shouldStop = true;
        logInfo("Search stop requested");
    }

    /**
     * Clean up all active tabs
     */
    async cleanup() {
        const tabsToClose = Array.from(this.activeTabs);
        this.activeTabs.clear();

        await Promise.all(
            tabsToClose.map(async (tabId) => {
                try {
                    await chrome.tabs.remove(tabId);
                } catch (error) {
                    logWarn(`Failed to close tab ${tabId}`, error.message);
                }
            })
        );

        this.isRunning = false;
        this.shouldStop = false;
    }
}

const searchManager = new SearchManager();

// ─── Message Handler ─────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.action === "startSearch") {
        if (searchManager.isRunning) {
            sendResponse({ ok: false, error: "A search is already running." });
            return false;
        }

        // Validate inputs
        const validation = validateKeywords(msg.keywords);
        if (!validation.valid) {
            sendResponse({ ok: false, error: validation.error });
            return false;
        }

        const maxResults = validateNumber(msg.maxResults, CONFIG.MAX_RESULTS_PER_KEYWORD);
        const scrolls = validateNumber(msg.scrolls, CONFIG.SCROLL_COUNT);
        const delayMs = validateNumber(msg.delayMs, {
            min: CONFIG.DELAY_BETWEEN_KEYWORDS.min * 1000,
            max: CONFIG.DELAY_BETWEEN_KEYWORDS.max * 1000,
            default: CONFIG.DELAY_BETWEEN_KEYWORDS.default * 1000,
        });

        // Start the search loop
        runFullSearch(validation.keywords, maxResults, scrolls, delayMs);
        sendResponse({ ok: true });
        return false;
    }

    if (msg.action === "getState") {
        chrome.storage.local.get(["searchState"], (d) => {
            sendResponse(d.searchState || { status: "idle", results: [], progress: 0 });
        });
        return true; // async
    }

    if (msg.action === "stopSearch") {
        searchManager.stop();
        sendResponse({ ok: true });
        return false;
    }
});

// ─── Full Search Orchestration ───────────────────────────────────

async function runFullSearch(keywords, maxResults, scrolls, delayMs) {
    searchManager.isRunning = true;
    searchManager.shouldStop = false;
    const allResults = [];
    const errors = [];

    await searchManager.saveState({
        status: "running",
        results: [],
        progress: 0,
        total: keywords.length,
        currentKeyword: "",
        message: "Starting search…",
    });

    for (let i = 0; i < keywords.length; i++) {
        if (searchManager.shouldStop) {
            await searchManager.saveState({
                status: "stopped",
                results: allResults,
                progress: i,
                total: keywords.length,
                message: "Search stopped by user.",
            });
            await searchManager.cleanup();
            return;
        }

        const keyword = keywords[i];
        await searchManager.saveState({
            status: "running",
            results: allResults,
            progress: i,
            total: keywords.length,
            currentKeyword: keyword,
            message: `Searching "${keyword}" (${i + 1}/${keywords.length})…`,
        });

        try {
            // Retry logic for each keyword
            const groups = await withRetry(
                async () => searchOneKeyword(keyword, maxResults, scrolls),
                CONFIG.MAX_RETRIES
            );

            allResults.push(...groups);
            logInfo(`Found ${groups.length} groups for "${keyword}"`);

            await searchManager.saveState({
                status: "running",
                results: allResults,
                progress: i + 1,
                total: keywords.length,
                currentKeyword: keyword,
                message: `Found ${groups.length} group(s) for "${keyword}".`,
            });
        } catch (error) {
            logError(`Failed to search "${keyword}"`, error.message);
            errors.push({
                keyword,
                error: error.message,
                code: error.code || "UNKNOWN",
                timestamp: Date.now(),
            });

            await searchManager.saveState({
                status: "running",
                results: allResults,
                progress: i + 1,
                total: keywords.length,
                currentKeyword: keyword,
                message: `⚠ Error searching "${keyword}": ${error.message}`,
            });
        }

        // Delay between keywords (skip after last)
        if (i < keywords.length - 1 && !searchManager.shouldStop) {
            const jitter = delayMs + Math.random() * CONFIG.SCROLL_JITTER.default;
            await searchManager.saveState({
                status: "running",
                results: allResults,
                progress: i + 1,
                total: keywords.length,
                currentKeyword: "",
                message: `⏳ Waiting ${(jitter / 1000).toFixed(1)}s before next search…`,
            });
            await sleep(jitter);
        }
    }

    // Auto-download CSV
    if (allResults.length > 0) {
        try {
            await downloadCSV(allResults);
        } catch (error) {
            logError("Auto-download failed", error.message);
            // Store results for manual download
            await searchManager.saveState({
                status: "done",
                results: allResults,
                progress: keywords.length,
                total: keywords.length,
                message: `✅ Found ${allResults.length} groups, but auto-download failed. Click "Download CSV" manually.`,
            });
        }
    } else {
        await searchManager.saveState({
            status: "done",
            results: allResults,
            progress: keywords.length,
            total: keywords.length,
            message: errors.length > 0
                ? `⚠ Search completed with ${errors.length} error(s). No results found.`
                : `✅ Done — No groups found.`,
        });
    }

    await searchManager.cleanup();
}

// ─── Search One Keyword ──────────────────────────────────────────

async function searchOneKeyword(keyword, maxResults, scrolls) {
    const encoded = encodeURIComponent(keyword);
    const url = `${CONFIG.FACEBOOK_SEARCH_URL}?q=${encoded}`;

    let tabId = null;
    try {
        // Rate limiting: wait if too many tabs are open
        await waitForAvailableSlot();

        const tab = await chrome.tabs.create({ url, active: false });
        tabId = tab.id;
        searchManager.activeTabs.add(tabId);

        logDebug(`Created tab ${tabId} for keyword: ${keyword}`);

        // Wait for tab to finish loading with proper cleanup
        await waitForTabLoad(tabId, CONFIG.PAGE_LOAD_TIMEOUT);

        // Extra settle time for Facebook's React rendering
        await sleep(CONFIG.PAGE_SETTLE_DELAY);

        // Verify we're not on login page
        const currentTab = await chrome.tabs.get(tabId);
        if (currentTab.url.toLowerCase().includes("/login")) {
            throw new SearchError("Redirected to login page", "LOGIN_REDIRECT", false);
        }

        // Inject and execute extraction
        const injection = await chrome.scripting.executeScript({
            target: { tabId },
            func: extractGroupsFromPage,
            args: [keyword, maxResults, scrolls],
        });

        const results = injection[0]?.result || [];
        logDebug(`Extracted ${results.length} groups from page`);

        return results;
    } catch (error) {
        if (error instanceof SearchError) {
            throw error;
        }
        throw new SearchError(`Search failed: ${error.message}`, "SEARCH_FAILED", true);
    } finally {
        // Always clean up the tab
        if (tabId) {
            searchManager.activeTabs.delete(tabId);
            await closeTab(tabId);
        }
    }
}

// ─── Rate Limiting ───────────────────────────────────────────────

async function waitForAvailableSlot() {
    while (searchManager.activeTabs.size >= CONFIG.MAX_CONCURRENT_TABS) {
        logDebug("Waiting for available slot...");
        await sleep(CONFIG.MIN_DELAY_BETWEEN_TABS);
    }
}

// ─── Tab Helpers ─────────────────────────────────────────────────

function waitForTabLoad(tabId, timeout) {
    return new Promise((resolve, reject) => {
        let listener = null;
        const timer = setTimeout(() => {
            if (listener) {
                chrome.tabs.onUpdated.removeListener(listener);
            }
            reject(new SearchError(`Tab load timeout after ${timeout}ms`, "TAB_TIMEOUT", true));
        }, timeout);

        listener = function listenerFn(id, info) {
            if (id === tabId && info.status === "complete") {
                clearTimeout(timer);
                chrome.tabs.onUpdated.removeListener(listenerFn);
                resolve();
            }
        };

        chrome.tabs.onUpdated.addListener(listener);
    });
}

async function closeTab(tabId) {
    try {
        await chrome.tabs.remove(tabId);
        logDebug(`Closed tab ${tabId}`);
    } catch (error) {
        logWarn(`Failed to close tab ${tabId}`, error.message);
    }
}

// ─── Auto CSV Download ───────────────────────────────────────────

async function downloadCSV(results) {
    const csv = toCSV(results, CSV_HEADERS);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });

    // Convert blob to data URL for chrome.downloads
    const dataUrl = await blobToDataURL(blob);

    await chrome.downloads.download({
        url: dataUrl,
        filename: CONFIG.CSV_FILENAME,
        saveAs: false,
    });

    logInfo(`Downloaded CSV with ${results.length} results`);
}

function blobToDataURL(blob) {
    return new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.readAsDataURL(blob);
    });
}

// ─── Service Worker Lifecycle ────────────────────────────────────

// Keep service worker alive during searches
chrome.alarms?.create("keepAlive", { periodInMinutes: 0.5 });
chrome.alarms?.onAlarm.addListener(() => {
    if (searchManager.isRunning) {
        logDebug("Service worker keep-alive triggered");
    }
});

// Cleanup on extension unload
chrome.runtime.onSuspend.addListener(async () => {
    logInfo("Service worker suspending, cleaning up tabs");
    await searchManager.cleanup();
});
